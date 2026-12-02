import path from "node:path";
import fsp from "node:fs/promises";

// Unified orchestration entry: the whole stateless refactor pipeline (analysis → testgen → refactor → test)
function statelessPrompt(projDir, context = {}) {
  const { from, review } = context;
  const flags = [];
  flags.push(`--review ${review === "on" ? "on" : "off"}`);
  if (from) flags.push(`--from ${from}`);
  const cli = `执行 /stateless "${projDir}" ${flags.join(" ")}`.trim();
  return (
    `${cli}`
  );
}

function resumePrompt(projDir) {
  const cli = `执行 /stateless "${projDir}"`.trim();
  return (
    `${cli}`
  );
}

export const validators = {
  async "stateless-analysis"({ projectDir, payload }) {
    const items = payload && Array.isArray(payload.items) ? payload.items : null;
    if (!items) {
      throw Object.assign(new Error("审核数据必须包含 items 数组"), { status: 400 });
    }

    const analysisFile = path.join(projectDir, ".stateless", "stateless-analysis-data.json");
    let analysisData;
    try {
      const raw = await fsp.readFile(analysisFile, "utf8");
      analysisData = JSON.parse(raw);
    } catch (e) {
      throw Object.assign(
        new Error(`无法读取 stateless-analysis-data.json: ${e.message}`),
        { status: 500 }
      );
    }

    const analysisItems = Array.isArray(analysisData.items) ? analysisData.items : [];
    const analysisById = new Map(analysisItems.map((item) => [String(item.id), item]));
    // Partial review is allowed: the payload is the subset of items the human
    // checked. Each submitted item must exist in the work order; items not
    // submitted stay unreviewed and are ignored by the refactor scope.
    const unknownItems = items.filter(
      (item) => !analysisById.has(String(item.id))
    );
    if (unknownItems.length > 0) {
      throw Object.assign(
        new Error(
          `审核数据包含未知 item: ${unknownItems.map((item) => item.id).join(", ")}`
        ),
        { status: 400 }
      );
    }

    // Write the updated analysis data back to the project
    if (analysisData && analysisData.items) {
      for (const reviewItem of items) {
        const target = analysisData.items.find((i) => i.id === reviewItem.id);
        if (target) {
          target.reviewed = reviewItem.reviewed;
          target.verdict =
            reviewItem.decision || reviewItem.verdict || target.verdict;
          target.note = reviewItem.note || "";
        }
      }
      await fsp.mkdir(path.dirname(analysisFile), { recursive: true });
      await fsp.writeFile(
        analysisFile,
        JSON.stringify(analysisData, null, 2),
        "utf8"
      );
    }

    return items;
  },
};

export default {
  id: "stateless",
  label: "无状态改造",
  artifactSubdir: ".stateless",
  stages: ["analysis", "testgen", "refactor", "test"],
  stageLabels: {
    analysis: "无状态分析",
    testgen: "测试基线",
    refactor: "无状态改造",
    test: "改造后分析",
  },
  // Shared status file: every stage writes its own entry here when it is
  // truly done. The pipeline manager prefers this file over per-stage
  // artifacts when deciding whether a stage has passed/failed.
  stageStatusFile: "stateless-pipeline-status.json",
  // Orchestration-level global artifacts, appended across all four stages
  // (stateless.log records stage start/end, review pause/resume, convergence
  // rounds); owned by no single stage — excluded from per-stage display and
  // runStage/--from cleanup (a fresh start from the first stage wipes the
  // whole .stateless directory anyway), listed globally only.
  sharedArtifacts: ["stateless.log"],
  // Orchestrated pipeline: the four stages share one orchestration prompt and
  // the agent advances analysis → testgen → refactor → test in one call. The
  // backend syncs stage state only via the status file (incl. the pipeline.current_stage breakpoint).
  orchestrated: true,
  artifacts: {
    analysis: ["stateless-analysis-data.json"],
    testgen: ["stateless-test-plan.json", "stateless-test-baseline.json"],
    refactor: ["stateless-refactor-state.json"],
    test: ["stateless-analysis-post-data.json"],
  },
  // Extra artifacts for frontend display only - merged into getStageArtifacts
  // response but NOT used by backend stage status determination.
  extraArtifacts: {
    test: ["stateless-analysis-data.json"],
  },
  reportArtifacts: {
    analysis: ["stateless-analysis-report.html"],
    test: ["stateless-analysis-post-report.html"],
  },
  logArtifacts: {
    testgen: ["stateless-testgen.log"],
    refactor: ["stateless-refactor.log"],
  },
  prerequisites: {
    analysis: [],
    testgen: ["analysis"],
    refactor: ["testgen"],
    test: ["refactor"],
  },
  // Unified orchestration entry: all four stages share the same prompt (the
  // whole pipeline in one call). Stage keys are kept: runStage ("rerun this
  // stage") passes --from <stage> via dispatchStage's options.from, while
  // autoAdvance injects no from so the skill resumes from its pipeline breakpoint.
  promptBuilders: {
    analysis: statelessPrompt,
    testgen: statelessPrompt,
    refactor: statelessPrompt,
    test: statelessPrompt,
  },

  resumePromptBuilder: resumePrompt,
  // The skill pauses for human review (--review on) by leaving pipeline.review=on /
  // current_stage=analysis in the status file. The backend translates that into the
  // analysis stage's waiting_review status (so the UI unlocks the review editor) and
  // uses this gate's validator to validate & persist the reviewed work order on submit.
  reviewGates: {
    analysis: {
      artifact: "stateless-analysis-data.json",
      validator: "stateless-analysis",
    },
  },
  initialReadyStages: ["analysis"],
};

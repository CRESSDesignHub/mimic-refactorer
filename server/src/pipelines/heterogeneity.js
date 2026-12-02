import path from "node:path";
import fsp from "node:fs/promises";

function stageStatusInstruction(stage, fileName) {
  if (!stage || !fileName) return "";
  return (
    `\n\n【阶段状态标记】\n` +
    `完成本阶段所有工作后，必须在项目根目录更新 ${fileName}，` +
    `JSON 格式如下（只更新当前阶段字段，不要删除其他阶段）：\n` +
    `{\n` +
    `  "${stage}": {\n` +
    `    "status": "passed" | "failed" | "blocked"\n` +
    `  }\n` +
    `}\n` +
    `注意：必须先完成本阶段全部工作（包括验证、写产物文件）后再写此标记，` +
    `标记写入前不要把当前阶段视为完成。`
  );
}

function buildHeterogeneityAnalysisPrompt(projDir, context = {}) {
  const { stage, stageStatusFile } = context;
  return (
    `请对项目 "${projDir}" 执行代码异构性分析。\n\n` +
    `【重要】必须通过一个全新的子代理（Agent）来完成以下所有工作。` +
    `主对话不得直接读取全量源码或修改任何文件。\n\n` +
    `子代理任务：\n` +
    `1. 调用 heterogeneity-analysis skill 识别项目中需要异构化改造的模块/代码\n` +
    `2. 在项目根目录产出（如已存在则先删除） heterogeneity-analysis-data.json\n` +
    `3. 返回精简回执（<300 行）, 包含: 发现项数、改造优先级、产物路径\n\n` +
    `主对话只接收子代理的回执，不复述完整内容` +
    stageStatusInstruction(stage, stageStatusFile)
  );
}

function buildHeterogeneityRefactorPrompt(projDir, context = {}) {
  const { stage, stageStatusFile, retry, retryCount } = context;
  const retryGuidance = retry
    ? `\n这是第 ${retryCount} 次重试。上一轮测试失败，请先回滚并调整方案后再实施。\n`
    : "";
  return (
    `请对项目 "${projDir}" 执行代码异构化改造。\n` +
    retryGuidance +
    `\n【重要】必须通过一个全新的子代理（Agent）来完成以下所有工作。\n\n` +
    `子代理任务：\n` +
    `1. 读取 heterogeneity-analysis-data.json 中已审核的改造项\n` +
    `2. 调用 heterogeneity-refactor skill 执行异构化改造\n` +
    `3. 在项目根目录产出（如已存在则先删除） heterogeneity-refactor-state.json\n` +
    `4. 返回精简回执（<300 行）, 包含: 改造项数、成功/失败统计、产物路径\n\n` +
    `主对话只接收子代理的回执，不复述完整内容` +
    stageStatusInstruction(stage, stageStatusFile)
  );
}

function buildHeterogeneityTestPrompt(projDir, context = {}) {
  const { stage, stageStatusFile } = context;
  return (
    `请对项目 "${projDir}" 执行代码异构化改造后的完整验证。\n\n` +
    `【重要】必须通过一个全新的子代理（Agent）来完成以下所有工作。\n\n` +
    `子代理任务：\n` +
    `1. 运行项目测试套件与构建流程\n` +
    `2. 在项目根目录产出（如已存在则先删除） heterogeneity-test-run.json, 包含总体结论\n` +
    `3. 返回精简回执（<300 行）, 包含: 测试结果统计、产物路径\n\n` +
    `主对话只接收子代理的回执，不复述完整内容` +
    stageStatusInstruction(stage, stageStatusFile)
  );
}

export const validators = {
  async "heterogeneity-analysis"({ projectDir, payload }) {
    const items = payload && Array.isArray(payload.items) ? payload.items : null;
    if (!items) {
      throw Object.assign(new Error("审核数据必须包含 items 数组"), { status: 400 });
    }

    const analysisFile = path.join(projectDir, "heterogeneity-analysis-data.json");
    let analysisData;
    try {
      const raw = await fsp.readFile(analysisFile, "utf8");
      analysisData = JSON.parse(raw);
    } catch (e) {
      throw Object.assign(
        new Error(`无法读取 heterogeneity-analysis-data.json: ${e.message}`),
        { status: 500 }
      );
    }

    const analysisItems = Array.isArray(analysisData.items) ? analysisData.items : [];
    const unreviewed = analysisItems.filter(
      (sourceItem) =>
        !items.find(
          (it) => String(it.id) === String(sourceItem.id) && it.reviewed === true
        )
    );
    if (unreviewed.length > 0) {
      throw Object.assign(
        new Error(
          `以下 item 尚未审核: ${unreviewed.map((item) => item.id).join(", ")}`
        ),
        { status: 400 }
      );
    }

    // Persist reviewed / verdict / note back to artifact
    if (analysisData && analysisData.items) {
      for (const reviewItem of items) {
        const target = analysisData.items.find(
          (i) => String(i.id) === String(reviewItem.id)
        );
        if (target) {
          target.reviewed = reviewItem.reviewed;
          target.verdict =
            reviewItem.decision || reviewItem.verdict || target.verdict;
          target.note = reviewItem.note || "";
        }
      }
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
  id: "heterogeneity",
  label: "异构化改造",
  stages: ["analysis", "refactor", "test"],
  // Shared status file: every stage writes its own entry here when it is
  // truly done. The pipeline manager prefers this file over per-stage
  // artifacts when deciding whether a stage has passed/failed.
  stageStatusFile: "heterogeneity-pipeline-status.json",
  artifacts: {
    analysis: ["heterogeneity-analysis-data.json"],
    refactor: ["heterogeneity-refactor-state.json"],
    test: ["heterogeneity-test-run.json"],
  },
  reportArtifacts: {},
  logArtifacts: {},
  prerequisites: {
    analysis: [],
    refactor: ["analysis"],
    test: ["refactor"],
  },
  promptBuilders: {
    analysis: buildHeterogeneityAnalysisPrompt,
    refactor: buildHeterogeneityRefactorPrompt,
    test: buildHeterogeneityTestPrompt,
  },
  reviewGates: {
    analysis: {
      artifact: "heterogeneity-analysis-data.json",
      validator: "heterogeneity-analysis",
    },
  },
  initialReadyStages: ["analysis"],
};

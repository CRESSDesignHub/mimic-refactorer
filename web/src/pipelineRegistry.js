import StatelessAnalysis from "./pipelines/stateless/statelessAnalysis.jsx";
import StatelessTestgen from "./pipelines/stateless/statelessTestgen.jsx";
import StatelessRefactor from "./pipelines/stateless/statelessRefactor.jsx";
import StatelessTest from "./pipelines/stateless/statelessTest.jsx";
import HeterogeneityAnalysis from "./pipelines/heterogeneity/heterogeneityAnalysis.jsx";

const BUILTIN_TYPES = [
  {
    id: "stateless",
    label: "pipeline.type.stateless",
    enabled: true,
    stages: [
      { key: "analysis", label: "pipeline.stage.statelessAnalysis" },
      { key: "testgen", label: "pipeline.stage.testGen" },
      { key: "refactor", label: "pipeline.stage.statelessRefactor" },
      { key: "test", label: "pipeline.stage.postAnalysis" },
    ],
    prerequisites: {
      analysis: [],
      testgen: ["analysis"],
      refactor: ["testgen"],
      test: ["refactor"],
    },
    detailComponents: {
      analysis: StatelessAnalysis,
      testgen: StatelessTestgen,
      refactor: StatelessRefactor,
      test: StatelessTest,
    },
  },
  {
    id: "heterogeneity",
    label: "pipeline.type.heterogeneous",
    enabled: false,
    stages: [
      { key: "analysis", label: "pipeline.stage.hetAnalysis" },
      { key: "refactor", label: "pipeline.stage.hetRefactor" },
      { key: "test", label: "pipeline.stage.hetVerify" },
    ],
    prerequisites: {
      analysis: [],
      refactor: ["analysis"],
      test: ["refactor"],
    },
    detailComponents: {
      analysis: HeterogeneityAnalysis,
      refactor: StatelessRefactor,
      test: StatelessTest,
    },
  },
];

const typesById = new Map(BUILTIN_TYPES.map((t) => [t.id, t]));

export const DEFAULT_TYPE = "stateless";

export function getPipelineType(typeId) {
  return typesById.get(typeId) || typesById.get(DEFAULT_TYPE);
}

export function listPipelineTypes() {
  return BUILTIN_TYPES.map(({ id, label, enabled, stages }) => ({
    id,
    label,
    enabled,
    stages: stages.map((s) => s.key),
  }));
}

export function getStageDetailComponent(typeId, stageKey) {
  const t = getPipelineType(typeId);
  return t.detailComponents[stageKey] || null;
}

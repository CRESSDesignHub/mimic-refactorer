// Skills module.
//
// Split out of index.js; centralizes:
//   - skill dir metadata parsing (SKILL.md frontmatter, etc.)
//   - project-level skill link maintenance (ensureSkillLinked / syncSkillsAcrossProjects)
//   - /api/skills* routes (list / create / edit / delete / upload-parse)
//
// Dependency injection: registerSkillRoutes(app, deps) needs index.js to inject
// saveConfig (config persistence), upload (multer instance), workspaceRoot.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { safeExtractZip } from "./zip.js";
import {
  SKILLS_DIR,
  enabledAgentIds,
  getGlobalConfig,
  writeProjectKimiConfig,
  writeProjectQwenConfig,
} from "./agent.js";

// Built-in skills cannot be deleted via the UI; user-created / uploaded skills can.
const BUILTIN_SKILLS = new Set(["stateless", "stateless-analysis", "stateless-testgen", "stateless-refactor"]);

// Logical skill bundles for the management UI. Physical directories stay flat
// because agents only discover skills at .claude/skills/<name>/SKILL.md; a
// nested layout would break discovery and the per-project symlink sync.
// A bundle pairs one orchestrator skill with the stage skills it delegates to
// via sub-agents (see skills/stateless/SKILL.md).
const SKILL_BUNDLES = [
  {
    id: "stateless",
    orchestrator: "stateless",
    members: ["stateless-analysis", "stateless-testgen", "stateless-refactor"],
  },
];

// Maps skill id -> { bundle, role } for list metadata.
const SKILL_BUNDLE_INFO = new Map();
for (const b of SKILL_BUNDLES) {
  SKILL_BUNDLE_INFO.set(b.orchestrator, { bundle: b.id, role: "orchestrator" });
  for (const m of b.members) {
    SKILL_BUNDLE_INFO.set(m, { bundle: b.id, role: "member" });
  }
}

// Sort key within the flat skill list: bundle skills first (orchestrator then
// members in declared order), user skills afterwards alphabetically.
const SKILL_ORDER = new Map();
SKILL_BUNDLES.forEach((b, groupIndex) => {
  SKILL_ORDER.set(b.orchestrator, { groupIndex, rank: 0 });
  b.members.forEach((m, i) => SKILL_ORDER.set(m, { groupIndex, rank: i + 1 }));
});
// Directory-name validation: consistent with the Claude Code / Trae
// convention — only lowercase letters, digits and hyphens, length 1-64.
// Prevents `../` / spaces / Chinese, etc. from steering later fs ops to
// unexpected paths, and lets the `name:` field in SKILL.md mirror the dir name.
function isValidSkillName(name) {
  return typeof name === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(name);
}

// The YAML frontmatter in SKILL.md only has name / description fields, but
// for robustness we hand-write a minimal line parser instead of pulling a yaml dependency.
function parseSkillFrontmatter(content) {
  const out = { name: "", description: "" };
  // Restrict the horizontal whitespace runs to spaces/tabs. The original
  // \s* overlapped with the following \r?\n quantifier and was flagged as a
  // ReDoS hotspot (S5852).
  const m = content.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return out;
  const body = m[1];
  // Key rule used to validate the text before the first colon. The character
  // classes are disjoint, so the anchored match is linear and cannot backtrack.
  const KEY_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*[ \t]*$/;
  for (const line of body.split(/\r?\n/)) {
    // Hand-parse "key: value": the old regex with adjacent [ \t]* / .*
    // quantifiers was flagged as a ReDoS hotspot (S5852).
    const colon = line.indexOf(":");
    if (colon <= 0 || !KEY_PREFIX_RE.test(line.slice(0, colon))) continue;
    const key = line.slice(0, colon).trim();
    let val = line.slice(colon + 1).trim();
    // Simple quote stripping: only handles matching " or '. Multi-line strings not supported.
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key === "name") out.name = val;
    else if (key === "description") out.description = val;
  }
  return out;
}

// SKILL.md assembly: frontmatter + body instructions. Instructions may be
// empty — though empty content is pointless, the frontend doesn't block it.
function buildSkillMd({ name, description, instructions }) {
  const safeDesc = String(description || "").replace(/"/g, '\\"');
  const front = `---\nname: ${name}\ndescription: "${safeDesc}"\n---\n`;
  const body = (instructions || "").trim();
  return body ? `${front}\n${body}\n` : front;
}

async function readSkillMeta(dirName) {
  const dir = path.join(SKILLS_DIR, dirName);
  let st;
  try {
    st = await fsp.stat(dir);
  } catch {
    return null;
  }
  if (!st.isDirectory()) return null;
  const md = path.join(dir, "SKILL.md");
  let raw = "";
  try {
    raw = await fsp.readFile(md, "utf8");
  } catch {
    // Dir exists but lacks SKILL.md: still return a record with empty description / instructions.
    return {
      id: dirName,
      name: dirName,
      description: "",
      instructions: "",
      builtin: BUILTIN_SKILLS.has(dirName),
      ...(SKILL_BUNDLE_INFO.get(dirName) || { bundle: null, role: null }),
    };
  }
  const fm = parseSkillFrontmatter(raw);
  const instructions = raw.replace(/^---[\s\S]*?---\s*\r?\n?/, "");
  return {
    id: dirName,
    name: fm.name || dirName,
    description: fm.description || "",
    instructions,
    builtin: BUILTIN_SKILLS.has(dirName),
    ...(SKILL_BUNDLE_INFO.get(dirName) || { bundle: null, role: null }),
  };
}

// Maintains skill links and per-agent config in a project (run on import /
// startup sync / every dispatch). Disabled agents get no config file and no
// skill links (requirement: disabled means no related writes at all).
export async function ensureSkillLinked(projectDir) {
  try {
    const enabled = new Set(enabledAgentIds());

    // .claude/skills is consumed by claude / opencode / qwen (qwen points to
    // it via skills.directories in .qwen/settings.json); maintain links only
    // when at least one is enabled; skip when all are disabled to avoid unused dirs.
    if (["claude", "opencode", "qwen"].some((id) => enabled.has(id))) {
      const skillRoots = [
        path.join(projectDir, ".claude", "skills"),
      ];
      let entries;
      try {
        entries = await fsp.readdir(SKILLS_DIR, { withFileTypes: true });
      } catch (e) {
        console.warn("skills dir unavailable:", e.message);
        return;
      }
      const disabled = new Set(
        Array.isArray(getGlobalConfig().disabledSkills)
          ? getGlobalConfig().disabledSkills
          : []
      );
      const validNames = new Set(
        entries.filter((d) => d.isDirectory()).map((d) => d.name)
      );
      for (const skillsRoot of skillRoots) {
        await fsp.mkdir(skillsRoot, { recursive: true });
        // First pass: unlink anything in this skill dir that is disabled OR
        // no longer exists in SKILLS_DIR (e.g. user deleted the skill).
        let existing = [];
        try {
          existing = await fsp.readdir(skillsRoot, { withFileTypes: true });
        } catch {}
        for (const d of existing) {
          const shouldExist =
            validNames.has(d.name) && !disabled.has(d.name);
          if (shouldExist) continue;
          const p = path.join(skillsRoot, d.name);
          try {
            const lst = await fsp.lstat(p);
            if (lst.isSymbolicLink() || lst.isFile()) {
              await fsp.unlink(p);
            } else if (lst.isDirectory()) {
              await fsp.rm(p, { recursive: true, force: true });
            }
          } catch {
            // best-effort cleanup
          }
        }
        // Second pass: link each enabled skill.
        for (const d of entries) {
          if (!d.isDirectory()) continue;
          if (disabled.has(d.name)) continue;
          const src = path.join(SKILLS_DIR, d.name);
          const target = path.join(skillsRoot, d.name);
          try {
            await fsp.access(target);
            continue; // already present
          } catch {}
          try {
            await fsp.symlink(src, target, "dir");
          } catch {
            // Fallback: recursive copy
            await fsp.cp(src, target, { recursive: true });
          }
        }
      }
    }

    // Kimi Code's per-project config.toml: generated only when kimi is enabled.
    // Written proactively (import / startup sync / every dispatch) so it always exists before the session.
    if (enabled.has("kimi")) {
      try {
        writeProjectKimiConfig(projectDir);
      } catch (e) {
        console.warn("write kimi config failed:", e.message);
      }
    }
    // Qwen Code (0.21.x) doesn't scan .claude/skills; it only reads the
    // .qwen/.agents skill dir. To unify skill dirs, skills.directories in
    // .qwen/settings.json points to the project's .claude/skills — generated only when qwen is enabled.
    if (enabled.has("qwen")) {
      try {
        writeProjectQwenConfig(projectDir);
      } catch (e) {
        console.warn("write qwen config failed:", e.message);
      }
    }
  } catch (e) {
    console.warn("skill link failed:", e.message);
  }
}

// Re-run ensureSkillLinked for every project in the workspace. Called
// after the disabled-skills list changes or a skill is created/deleted
// so links reflect the new state without waiting for the next project
// import / PTY spawn.
export async function syncSkillsAcrossProjects(workspaceRoot) {
  let entries;
  try {
    entries = await fsp.readdir(workspaceRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of entries) {
    if (!d.isDirectory() && !d.isSymbolicLink()) continue;
    const dir = path.join(workspaceRoot, d.name);
    try {
      const st = await fsp.stat(dir);
      if (!st.isDirectory()) continue;
    } catch {
      continue;
    }
    await ensureSkillLinked(dir);
  }
}

// Registers /api/skills* routes. deps are injected by index.js:
//   saveConfig       — persists globalConfig to .local-config.json
//   upload           — shared multer instance (file uploads)
//   handleUploadError — multer error middleware (e.g. file size limit)
//   workspaceRoot    — workspace root (used by syncSkillsAcrossProjects)
export function registerSkillRoutes(app, { saveConfig, upload, handleUploadError, workspaceRoot }) {
  app.get("/api/skills", async (_req, res) => {
    try {
      let entries = [];
      try {
        entries = await fsp.readdir(SKILLS_DIR, { withFileTypes: true });
      } catch {}
      const disabled = new Set(
        Array.isArray(getGlobalConfig().disabledSkills)
          ? getGlobalConfig().disabledSkills
          : []
      );
      const items = [];
      for (const d of entries) {
        if (!d.isDirectory()) continue;
        const meta = await readSkillMeta(d.name);
        if (!meta) continue;
        items.push({ ...meta, enabled: !disabled.has(d.name) });
      }
      items.sort((a, b) => {
        // Bundle skills first (orchestrator then declared member order),
        // followed by user skills sorted by id.
        const oa = SKILL_ORDER.get(a.id);
        const ob = SKILL_ORDER.get(b.id);
        if (oa && ob) {
          return oa.groupIndex !== ob.groupIndex
            ? oa.groupIndex - ob.groupIndex
            : oa.rank - ob.rank;
        }
        if (oa || ob) return oa ? -1 : 1;
        return a.id.localeCompare(b.id);
      });
      res.json({
        skills: items,
        bundles: SKILL_BUNDLES,
      });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // Create / edit skills. POST: create when id doesn't exist; 400 if it does.
  // PUT: id must exist; overwrites description / instructions; id can't change.
  app.post("/api/skills", async (req, res) => {
    try {
      const { id, description, instructions } = req.body || {};
      if (!isValidSkillName(id)) {
        return res.status(400).json({
          error: "id 必须是 1-64 位的小写字母、数字或连字符，且以字母/数字开头",
        });
      }
      const dir = path.join(SKILLS_DIR, id);
      if (fs.existsSync(dir)) {
        return res.status(409).json({ error: "同名技能已存在" });
      }
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(
        path.join(dir, "SKILL.md"),
        buildSkillMd({ name: id, description, instructions }),
        "utf8"
      );
      // New skills are enabled by default; drop the id from disabled (if previously disabled).
      const cfg = getGlobalConfig();
      if (Array.isArray(cfg.disabledSkills)) {
        cfg.disabledSkills = cfg.disabledSkills.filter((n) => n !== id);
        saveConfig();
      }
      syncSkillsAcrossProjects(workspaceRoot).catch((e) =>
        console.warn("sync skills failed:", e.message)
      );
      res.json({ ok: true, id });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  app.put("/api/skills/:id", async (req, res) => {
    try {
      const { id } = req.params;
      if (!isValidSkillName(id)) return res.status(400).json({ error: "非法技能 id" });
      const dir = path.join(SKILLS_DIR, id);
      if (!fs.existsSync(dir)) return res.status(404).json({ error: "not found" });
      const { description, instructions } = req.body || {};
      await fsp.writeFile(
        path.join(dir, "SKILL.md"),
        buildSkillMd({ name: id, description, instructions }),
        "utf8"
      );
      syncSkillsAcrossProjects(workspaceRoot).catch((e) =>
        console.warn("sync skills failed:", e.message)
      );
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  app.delete("/api/skills/:id", async (req, res) => {
    try {
      const { id } = req.params;
      if (!isValidSkillName(id)) return res.status(400).json({ error: "非法技能 id" });
      if (BUILTIN_SKILLS.has(id)) {
        return res.status(400).json({ error: "内置技能不可删除" });
      }
      const dir = path.join(SKILLS_DIR, id);
      if (!fs.existsSync(dir)) return res.status(404).json({ error: "not found" });
      await fsp.rm(dir, { recursive: true, force: true });
      // Remove the id from the disabled list so the config stays clean.
      const cfg = getGlobalConfig();
      if (Array.isArray(cfg.disabledSkills)) {
        const next = cfg.disabledSkills.filter((n) => n !== id);
        if (next.length !== cfg.disabledSkills.length) {
          cfg.disabledSkills = next;
          saveConfig();
        }
      }
      syncSkillsAcrossProjects(workspaceRoot).catch((e) =>
        console.warn("sync skills failed:", e.message)
      );
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // zip / .skill parsing: reads only SKILL.md from the archive and returns
  // name / description / instructions for the frontend to preview and edit
  // in a dialog; the real write is done by POST /api/skills. This removes the
  // implicit "upload ⇒ add" side effect so users confirm content first.
  app.post("/api/skills/parse", upload.single("file"), handleUploadError, async (req, res) => {
    let tmpDir = null;
    try {
      if (!req.file) return res.status(400).json({ error: "file required" });
      tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "srf-skill-"));
      await safeExtractZip(req.file.path, tmpDir);
      await fsp.unlink(req.file.path).catch(() => {});

      // Detect the zip layout: if the root holds a single subdir that has a
      // SKILL.md, treat that subdir as the skill root; otherwise use tmpDir itself.
      let skillRoot = tmpDir;
      const rootEntries = await fsp.readdir(tmpDir, { withFileTypes: true });
      if (
        rootEntries.length === 1 &&
        rootEntries[0].isDirectory() &&
        fs.existsSync(path.join(tmpDir, rootEntries[0].name, "SKILL.md"))
      ) {
        skillRoot = path.join(tmpDir, rootEntries[0].name);
      }
      const mdPath = path.join(skillRoot, "SKILL.md");
      if (!fs.existsSync(mdPath)) {
        return res.status(400).json({ error: "压缩包缺少 SKILL.md" });
      }
      const raw = await fsp.readFile(mdPath, "utf8");
      const fm = parseSkillFrontmatter(raw);
      const instructions = raw.replace(/^---[\s\S]*?---\s*\r?\n?/, "");
      // Suggested id: from frontmatter.name, else the zip file name; always
      // normalized to a valid charset, though the frontend can still change it.
      const rawId = fm.name || path.parse(req.file.originalname).name;
      const id = String(rawId).toLowerCase().replace(/[^a-z0-9-]/g, "-");
      res.json({
        id,
        name: fm.name || id,
        description: fm.description || "",
        instructions,
      });
    } catch (e) {
      res.status(500).json({ error: e.message });
    } finally {
      if (tmpDir) {
        fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  });
}

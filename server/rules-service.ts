import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  atomicWrite,
  authorize,
  estimateTokens,
  Failure,
  hash,
  Repository,
  type RuleAgentType,
  type RuleSourceRecord,
} from "./storage.js";

export const EMPTY_RULE_FINGERPRINT = hash("__EMPTY_RULE_FILE__");

export type RuleAgentMeta = {
  agent: RuleAgentType;
  displayName: string;
  defaultFileHint: string;
};

export const RULE_AGENTS: RuleAgentMeta[] = [
  { agent: "claude", displayName: "Claude Code", defaultFileHint: "CLAUDE.md" },
  { agent: "codex", displayName: "Codex", defaultFileHint: "AGENTS.md" },
  { agent: "gemini", displayName: "Gemini CLI", defaultFileHint: "GEMINI.md" },
  {
    agent: "antigravity",
    displayName: "Antigravity",
    defaultFileHint: "~/.gemini/GEMINI.md / .agent/rules/*.md",
  },
  {
    agent: "cursor",
    displayName: "Cursor",
    defaultFileHint: ".cursorrules / .cursor/rules/*.mdc",
  },
  {
    agent: "windsurf",
    displayName: "Windsurf",
    defaultFileHint: ".windsurfrules / .windsurf/rules/*.md",
  },
  {
    agent: "copilot",
    displayName: "GitHub Copilot",
    defaultFileHint: ".github/copilot-instructions.md",
  },
  {
    agent: "cline",
    displayName: "Cline / Roo",
    defaultFileHint: ".clinerules",
  },
  {
    agent: "custom",
    displayName: "自定义规则",
    defaultFileHint: "*.md / *.mdc",
  },
];

const AGENT_NAME_MAP = new Map(
  RULE_AGENTS.map((item) => [item.agent, item.displayName]),
);

const ALLOWED_BASENAMES = new Set([
  ".cursorrules",
  ".windsurfrules",
  ".clinerules",
  "claude.md",
  "claude.local.md",
  "agents.md",
  "gemini.md",
  "copilot-instructions.md",
]);

const ALLOWED_EXTENSIONS = new Set([".md", ".mdc", ".txt"]);

function expandHome(rawPath: string) {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function makeRuleId(normalizedPath: string) {
  return hash(normalizedPath).slice(0, 16);
}

function validateRuleFilePath(targetPath: string) {
  const base = path.basename(targetPath).toLowerCase();
  const ext = path.extname(base);
  if (!ALLOWED_BASENAMES.has(base) && !ALLOWED_EXTENSIONS.has(ext)) {
    throw new Failure(
      "PATH_NOT_ALLOWED",
      "规则文件仅支持 .md / .mdc / .txt 或常见规则文件（如 .cursorrules、.windsurfrules、.clinerules）",
    );
  }
}

export function ruleBudgetLevel(
  estimatedTokens: number,
): "ok" | "watch" | "heavy" {
  if (estimatedTokens >= 6000) return "heavy";
  if (estimatedTokens >= 3000) return "watch";
  return "ok";
}

export type RulePreset = {
  agent: RuleAgentType;
  label: string;
  scope: "global" | "project";
  path: string;
  hint: string;
  exists: boolean;
  registered: boolean;
};

export type RuleSourceView = RuleSourceRecord & {
  agentDisplayName: string;
  exists: boolean;
  available: boolean;
  size: number;
  lineCount: number;
  charCount: number;
  estimatedTokens: number;
  budgetLevel: "ok" | "watch" | "heavy";
  modifiedAt: string | null;
  fingerprint: string;
  error?: string;
};

export type ScannedRuleCandidate = {
  agent: RuleAgentType;
  agentDisplayName: string;
  label: string;
  scope: "project";
  path: string;
  relativePath: string;
  size: number;
  estimatedTokens: number;
  registered: boolean;
};

export class RulesService {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(public repository: Repository) {}

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn);
    this.queue = result.catch(() => {});
    return result;
  }

  agents() {
    return RULE_AGENTS;
  }

  async presets(): Promise<RulePreset[]> {
    const state = await this.repository.read();
    const registered = new Set(
      (state.ruleSources || []).map((item) => path.resolve(item.path)),
    );
    const home = os.homedir();
    const candidates: Omit<RulePreset, "exists" | "registered">[] = [
      {
        agent: "claude",
        label: "Claude Code 全局规则",
        scope: "global",
        path: path.join(home, ".claude", "CLAUDE.md"),
        hint: "对所有 Claude Code 会话生效（~/.claude/CLAUDE.md）",
      },
      {
        agent: "codex",
        label: "Codex 全局规则",
        scope: "global",
        path: path.join(home, ".codex", "AGENTS.md"),
        hint: "对所有 Codex 会话生效（~/.codex/AGENTS.md）",
      },
      {
        agent: "gemini",
        label: "Gemini / Antigravity 全局规则",
        scope: "global",
        path: path.join(home, ".gemini", "GEMINI.md"),
        hint: "对 Gemini CLI 及相关工具生效（~/.gemini/GEMINI.md）",
      },
    ];
    return Promise.all(
      candidates.map(async (item) => {
        const resolved = path.resolve(item.path);
        const stat = await fs.lstat(resolved).catch(() => null);
        return {
          ...item,
          path: resolved,
          exists: Boolean(stat && !stat.isSymbolicLink() && stat.isFile()),
          registered: registered.has(resolved),
        };
      }),
    );
  }

  async scanProject(rawProjectPath: string): Promise<{
    projectPath: string;
    candidates: ScannedRuleCandidate[];
  }> {
    const expanded = expandHome(rawProjectPath);
    if (!path.isAbsolute(expanded)) {
      throw new Failure(
        "PATH_NOT_ALLOWED",
        "请输入项目根目录的绝对路径或 ~/ 路径",
      );
    }
    const stat = await fs.lstat(expanded).catch((e: any) => {
      if (e.code === "ENOENT")
        throw new Failure("DIRECTORY_UNAVAILABLE", "项目目录不存在");
      throw e;
    });
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Failure(
        "PATH_NOT_ALLOWED",
        "项目目录必须是普通文件夹且不能是符号链接",
      );
    }
    const projectRoot = await fs.realpath(expanded);
    const state = await this.repository.read();
    const registered = new Set(
      (state.ruleSources || []).map((item) => path.resolve(item.path)),
    );
    const projectName = path.basename(projectRoot);
    const candidates: ScannedRuleCandidate[] = [];
    const seen = new Set<string>();

    const tryAdd = async (
      relPath: string,
      agent: RuleAgentType,
      labelSuffix: string,
    ) => {
      const target = path.join(projectRoot, relPath);
      const fileStat = await fs.lstat(target).catch(() => null);
      if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) return;
      const real = await authorize(projectRoot, target);
      if (seen.has(real)) return;
      seen.add(real);
      const content = await fs.readFile(real, "utf8").catch(() => "");
      candidates.push({
        agent,
        agentDisplayName: AGENT_NAME_MAP.get(agent) || agent,
        label: `${projectName} · ${labelSuffix}`,
        scope: "project",
        path: real,
        relativePath: relPath.replace(/\\/g, "/"),
        size: fileStat.size,
        estimatedTokens: estimateTokens(content),
        registered: registered.has(real),
      });
    };

    const singleFiles: [string, RuleAgentType, string][] = [
      ["CLAUDE.md", "claude", "CLAUDE.md"],
      ["CLAUDE.local.md", "claude", "CLAUDE.local.md"],
      ["AGENTS.md", "codex", "AGENTS.md"],
      ["GEMINI.md", "gemini", "GEMINI.md"],
      [".cursorrules", "cursor", ".cursorrules"],
      [".windsurfrules", "windsurf", ".windsurfrules"],
      [".clinerules", "cline", ".clinerules"],
      [
        path.join(".github", "copilot-instructions.md"),
        "copilot",
        "copilot-instructions.md",
      ],
    ];
    for (const [rel, agent, suffix] of singleFiles) {
      await tryAdd(rel, agent, suffix);
    }

    const ruleDirs: [string, RuleAgentType, RegExp][] = [
      [path.join(".cursor", "rules"), "cursor", /\.(mdc|md)$/i],
      [path.join(".windsurf", "rules"), "windsurf", /\.md$/i],
      [path.join(".claude", "rules"), "claude", /\.md$/i],
      [path.join(".agent", "rules"), "antigravity", /\.md$/i],
      [path.join(".agents", "rules"), "codex", /\.md$/i],
    ];
    for (const [dirRel, agent, pattern] of ruleDirs) {
      const dirAbs = path.join(projectRoot, dirRel);
      const dirStat = await fs.lstat(dirAbs).catch(() => null);
      if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory())
        continue;
      const entries = await fs
        .readdir(dirAbs, { withFileTypes: true })
        .catch(() => []);
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (!entry.isFile() || entry.isSymbolicLink()) continue;
        if (!pattern.test(entry.name)) continue;
        const rel = path.join(dirRel, entry.name);
        await tryAdd(rel, agent, `${dirRel.replace(/\\/g, "/")}/${entry.name}`);
      }
    }

    return { projectPath: projectRoot, candidates };
  }

  private async inspectSource(
    source: RuleSourceRecord,
  ): Promise<RuleSourceView> {
    const baseView: RuleSourceView = {
      ...source,
      agentDisplayName: AGENT_NAME_MAP.get(source.agent) || source.agent,
      exists: false,
      available: true,
      size: 0,
      lineCount: 0,
      charCount: 0,
      estimatedTokens: 0,
      budgetLevel: "ok",
      modifiedAt: null,
      fingerprint: EMPTY_RULE_FINGERPRINT,
    };
    try {
      const stat = await fs.lstat(source.path).catch((e: any) => {
        if (e.code === "ENOENT") return null;
        throw e;
      });
      if (!stat) {
        return baseView;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return {
          ...baseView,
          exists: true,
          available: false,
          error: "目标路径不是普通文件或使用了符号链接",
        };
      }
      const content = await fs.readFile(source.path, "utf8");
      const tokens = estimateTokens(content);
      return {
        ...baseView,
        exists: true,
        available: true,
        size: stat.size,
        lineCount: content ? content.split(/\r?\n/).length : 0,
        charCount: content.length,
        estimatedTokens: tokens,
        budgetLevel: ruleBudgetLevel(tokens),
        modifiedAt: stat.mtime.toISOString(),
        fingerprint: hash(content),
      };
    } catch (error: any) {
      return {
        ...baseView,
        available: false,
        error: error.message || "无法读取规则文件",
      };
    }
  }

  async sources(filters?: {
    agent?: RuleAgentType;
    scope?: "global" | "project";
    query?: string;
  }): Promise<RuleSourceView[]> {
    const state = await this.repository.read();
    const views = await Promise.all(
      (state.ruleSources || []).map((source) => this.inspectSource(source)),
    );
    const q = (filters?.query || "").trim().toLowerCase();
    return views.filter((item) => {
      if (filters?.agent && item.agent !== filters.agent) return false;
      if (filters?.scope && item.scope !== filters.scope) return false;
      if (
        q &&
        !`${item.label} ${item.path} ${item.agentDisplayName}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      return true;
    });
  }

  async registerSource(input: {
    agent: RuleAgentType;
    path: string;
    label?: string;
    scope?: "global" | "project";
  }) {
    return this.exclusive(async () => {
      const expanded = expandHome(input.path);
      if (!path.isAbsolute(expanded)) {
        throw new Failure(
          "PATH_NOT_ALLOWED",
          "请填写绝对路径或 ~/ 开头的规则文件路径",
        );
      }
      const resolved = path.resolve(expanded);
      validateRuleFilePath(resolved);

      const stat = await fs.lstat(resolved).catch((e: any) => {
        if (e.code === "ENOENT") return null;
        throw e;
      });
      if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
        throw new Failure("PATH_NOT_ALLOWED", "规则文件不能是目录或符号链接");
      }
      const normalized = stat ? await fs.realpath(resolved) : resolved;
      const state = await this.repository.read();
      const list = state.ruleSources || [];
      if (list.some((item) => path.resolve(item.path) === normalized)) {
        throw new Failure("RULE_SOURCE_EXISTS", "该规则文件已经登记", 409);
      }

      const defaultScope: "global" | "project" =
        input.scope ||
        (normalized.startsWith(path.join(os.homedir(), "."))
          ? "global"
          : "project");
      const record: RuleSourceRecord = {
        id: makeRuleId(normalized),
        agent: input.agent,
        label:
          (input.label || "").trim() ||
          `${AGENT_NAME_MAP.get(input.agent) || input.agent} · ${path.basename(normalized)}`,
        scope: defaultScope,
        path: normalized,
        enabled: true,
      };
      state.ruleSources = [...list, record];
      await this.repository.write(state);
      await this.repository.appendOperation({
        operation: "rule_source_add",
        directoryId: record.id,
        path: record.path,
        status: "success",
        message: `登记规则文件：${record.label}`,
      });
      return this.inspectSource(record);
    });
  }

  async removeSource(sourceId: string) {
    return this.exclusive(async () => {
      const state = await this.repository.read();
      const list = state.ruleSources || [];
      const target = list.find((item) => item.id === sourceId);
      if (!target) {
        throw new Failure("NOT_FOUND", "未找到对应的规则登记", 404);
      }
      state.ruleSources = list.filter((item) => item.id !== sourceId);
      await this.repository.write(state);
      await this.repository.appendOperation({
        operation: "rule_source_remove",
        directoryId: target.id,
        path: target.path,
        status: "success",
        message: `移除规则登记（保留磁盘文件）：${target.label}`,
      });
      return { removed: true, id: sourceId };
    });
  }

  private async locateSource(sourceId: string) {
    const state = await this.repository.read();
    const source = (state.ruleSources || []).find(
      (item) => item.id === sourceId,
    );
    if (!source) {
      throw new Failure("NOT_FOUND", "未找到对应的规则文件", 404);
    }
    return source;
  }

  async detail(sourceId: string) {
    const source = await this.locateSource(sourceId);
    const view = await this.inspectSource(source);
    if (!view.available) {
      throw new Failure("PATH_NOT_ALLOWED", view.error || "规则文件不可用");
    }
    const content = view.exists ? await fs.readFile(source.path, "utf8") : "";
    const backups = await this.repository.listBackups("rules", source.id);
    return {
      ...view,
      content,
      backups,
    };
  }

  async resolveOpenTarget(sourceId: string): Promise<string> {
    const source = await this.locateSource(sourceId);
    validateRuleFilePath(source.path);
    const stat = await fs.lstat(source.path).catch((e: any) => {
      if (e.code === "ENOENT") {
        throw new Failure(
          "FILE_NOT_FOUND",
          "规则文件尚未创建，请先保存后再用外部编辑器打开",
          404,
        );
      }
      throw e;
    });
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Failure("PATH_NOT_ALLOWED", "规则文件不能是目录或符号链接");
    }
    return fs.realpath(source.path);
  }

  async save(
    sourceId: string,
    content: string,
    expectedFingerprint: string,
    force = false,
  ) {
    return this.exclusive(async () => {
      const source = await this.locateSource(sourceId);
      try {
        validateRuleFilePath(source.path);
        const stat = await fs.lstat(source.path).catch((e: any) => {
          if (e.code === "ENOENT") return null;
          throw e;
        });
        if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
          throw new Failure("PATH_NOT_ALLOWED", "规则文件不能是目录或符号链接");
        }
        const existed = Boolean(stat);
        const current = existed ? await fs.readFile(source.path, "utf8") : "";
        const currentFingerprint = existed
          ? hash(current)
          : EMPTY_RULE_FINGERPRINT;

        if (!force && currentFingerprint !== expectedFingerprint) {
          throw new Failure(
            "CONFLICT",
            "规则文件已被外部修改，你的草稿已保留",
            409,
          );
        }

        if (existed && current !== content) {
          await this.repository.createBackup(
            "rules",
            source.id,
            current,
            source.path,
            10,
          );
        }
        await fs.mkdir(path.dirname(source.path), { recursive: true });
        await atomicWrite(source.path, content);
        await this.repository.appendOperation({
          operation: "rule_update",
          directoryId: source.id,
          path: source.path,
          status: "success",
          message: existed
            ? `更新规则：${source.label}`
            : `创建规则：${source.label}`,
        });
        const view = await this.inspectSource(source);
        const backups = await this.repository.listBackups("rules", source.id);
        return {
          ...view,
          content,
          backups,
        };
      } catch (error: any) {
        await this.repository.appendOperation({
          operation: "rule_update",
          directoryId: source.id,
          path: source.path,
          status: "failed",
          errorCode: error.code || "IO_ERROR",
          message: error.message,
        });
        throw error;
      }
    });
  }

  async readBackup(sourceId: string, backupId: string) {
    const source = await this.locateSource(sourceId);
    return this.repository.readBackup("rules", source.id, backupId);
  }

  async restoreBackup(
    sourceId: string,
    backupId: string,
    expectedFingerprint: string,
    force = false,
  ) {
    return this.exclusive(async () => {
      const source = await this.locateSource(sourceId);
      try {
        const entry = await this.repository.readBackup(
          "rules",
          source.id,
          backupId,
        );
        const stat = await fs.lstat(source.path).catch((e: any) => {
          if (e.code === "ENOENT") return null;
          throw e;
        });
        if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
          throw new Failure("PATH_NOT_ALLOWED", "规则文件不能是目录或符号链接");
        }
        const existed = Boolean(stat);
        const current = existed ? await fs.readFile(source.path, "utf8") : "";
        const currentFingerprint = existed
          ? hash(current)
          : EMPTY_RULE_FINGERPRINT;
        if (!force && currentFingerprint !== expectedFingerprint) {
          throw new Failure(
            "CONFLICT",
            "规则文件已被外部修改，请确认是否仍要从备份恢复",
            409,
          );
        }
        if (existed && current !== entry.content) {
          await this.repository.createBackup(
            "rules",
            source.id,
            current,
            source.path,
            10,
          );
        }
        await fs.mkdir(path.dirname(source.path), { recursive: true });
        await atomicWrite(source.path, entry.content);
        await this.repository.appendOperation({
          operation: "rule_restore",
          directoryId: source.id,
          path: source.path,
          status: "success",
          message: `从备份 ${backupId} 恢复规则：${source.label}`,
        });
        const view = await this.inspectSource(source);
        const backups = await this.repository.listBackups("rules", source.id);
        return {
          ...view,
          content: entry.content,
          backups,
        };
      } catch (error: any) {
        await this.repository.appendOperation({
          operation: "rule_restore",
          directoryId: source.id,
          path: source.path,
          status: "failed",
          errorCode: error.code || "IO_ERROR",
          message: error.message,
        });
        throw error;
      }
    });
  }
}

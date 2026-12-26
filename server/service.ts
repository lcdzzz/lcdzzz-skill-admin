import * as fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import YAML from "yaml";
import { makeExportZip, prepareExport } from "./export.js";
import {
  readImportPackage,
  inspectImportTarget,
  installImportedSkill,
  type ImportPackage,
} from "./import.js";
import {
  Repository,
  Failure,
  hash,
  estimateTokens,
  inside,
  authorize,
  atomicWrite,
  type Operation,
  type SkillMetaRecord,
} from "./storage.js";

export type SkillDiagnosticIssue = {
  level: "error" | "warning" | "info";
  code: string;
  message: string;
};

export type SkillDiagnostics = {
  status: "healthy" | "warning" | "error";
  score: number;
  charCount: number;
  lineCount: number;
  estimatedTokens: number;
  auxFileCount: number;
  hasFrontMatter: boolean;
  hasName: boolean;
  hasDescription: boolean;
  descriptionLength: number;
  hasChineseDescription: boolean;
  hasWhenToUse: boolean;
  hasInstructions: boolean;
  issues: SkillDiagnosticIssue[];
};

export type AuxiliaryFileEntry = {
  relativePath: string;
  size: number;
  modifiedAt: string;
  category: "script" | "reference" | "asset" | "other";
};

const AUX_SKIP_NAMES = new Set([
  ".git",
  "node_modules",
  ".DS_Store",
  ".skill-manager",
  "__pycache__",
]);

export function diagnoseSkill(
  content: string,
  auxFileCount = 0,
): SkillDiagnostics {
  const issues: SkillDiagnosticIssue[] = [];
  const charCount = content.length;
  const lineCount = content ? content.split(/\r?\n/).length : 0;
  const estimatedTokens = estimateTokens(content);
  let hasFrontMatter = false;
  let hasName = false;
  let hasDescription = false;
  let description = "";
  let body = content;

  if (/^---\r?\n/.test(content)) {
    const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!match) {
      issues.push({
        level: "error",
        code: "FRONT_MATTER_UNCLOSED",
        message: "YAML front matter 缺少结束分隔线 ---",
      });
    } else {
      hasFrontMatter = true;
      body = content.slice(match[0].length);
      try {
        const metadata = YAML.parse(match[1]);
        if (
          metadata &&
          typeof metadata === "object" &&
          !Array.isArray(metadata)
        ) {
          if (typeof metadata.name === "string" && metadata.name.trim()) {
            hasName = true;
          }
          if (
            typeof metadata.description === "string" &&
            metadata.description.trim()
          ) {
            hasDescription = true;
            description = metadata.description.trim();
          }
        } else {
          issues.push({
            level: "error",
            code: "FRONT_MATTER_INVALID",
            message: "YAML front matter 必须为键值对对象",
          });
        }
      } catch (error: any) {
        issues.push({
          level: "error",
          code: "YAML_PARSE_ERROR",
          message: `YAML 解析失败：${error.message}`,
        });
      }
    }
  } else {
    issues.push({
      level: "warning",
      code: "MISSING_FRONT_MATTER",
      message:
        "缺少 YAML front matter，部分 Agent 可能无法自动识别 name/description",
    });
  }

  if (!hasName) {
    issues.push({
      level: "warning",
      code: "MISSING_NAME",
      message: "建议在 front matter 中填写 name 字段",
    });
  }
  if (!hasDescription) {
    issues.push({
      level: "warning",
      code: "MISSING_DESCRIPTION",
      message: "缺少 description，Agent 将难以判断何时自动触发此 Skill",
    });
  } else if (description.length < 15) {
    issues.push({
      level: "info",
      code: "SHORT_DESCRIPTION",
      message: "description 较短，建议补充具体触发场景或关键词",
    });
  } else if (description.length > 500) {
    issues.push({
      level: "warning",
      code: "LONG_DESCRIPTION",
      message: "description 超过 500 字，会增加每轮对话的系统提示词开销",
    });
  }

  const hasWhenToUse =
    /^#{1,3}\s*(when\s+to\s+use|适用场景|使用场景|触发条件)/im.test(body);
  const hasInstructions =
    /^#{1,3}\s*(instructions?|步骤|执行步骤|工作流程|规范|指南)/im.test(body);
  if (!body.trim()) {
    issues.push({
      level: "warning",
      code: "EMPTY_BODY",
      message: "正文指令为空",
    });
  } else {
    if (!hasWhenToUse) {
      issues.push({
        level: "info",
        code: "NO_WHEN_TO_USE",
        message: "建议补充「适用场景 / When to use」小节，明确边界",
      });
    }
    if (!hasInstructions) {
      issues.push({
        level: "info",
        code: "NO_INSTRUCTIONS",
        message: "建议用清晰标题组织执行步骤（如 ## Instructions）",
      });
    }
  }

  if (estimatedTokens > 4000) {
    issues.push({
      level: "warning",
      code: "LARGE_TOKEN_FOOTPRINT",
      message: `估算体积约 ${estimatedTokens} tokens，建议将长参考资料拆到 references/ 目录按需读取`,
    });
  }

  let score = 100;
  for (const issue of issues) {
    if (issue.level === "error") score -= 35;
    else if (issue.level === "warning") score -= 15;
    else score -= 5;
  }
  score = Math.max(0, score);

  const status: SkillDiagnostics["status"] = issues.some(
    (item) => item.level === "error",
  )
    ? "error"
    : issues.some((item) => item.level === "warning")
      ? "warning"
      : "healthy";

  return {
    status,
    score,
    charCount,
    lineCount,
    estimatedTokens,
    auxFileCount,
    hasFrontMatter,
    hasName,
    hasDescription,
    descriptionLength: description.length,
    hasChineseDescription: /[\u3400-\u9fff]/.test(description),
    hasWhenToUse,
    hasInstructions,
    issues,
  };
}

function classifyAuxFile(relativePath: string): AuxiliaryFileEntry["category"] {
  const lower = relativePath.toLowerCase();
  if (
    lower.startsWith("scripts/") ||
    /\.(sh|bash|zsh|py|js|mjs|cjs|ts|ps1)$/.test(lower)
  ) {
    return "script";
  }
  if (
    lower.startsWith("references/") ||
    lower.startsWith("docs/") ||
    /\.(md|txt|json|yaml|yml)$/.test(lower)
  ) {
    return "reference";
  }
  if (lower.startsWith("assets/") || lower.startsWith("templates/")) {
    return "asset";
  }
  return "other";
}

export class Manager {
  private queue: Promise<unknown> = Promise.resolve();
  private pendingImports = new Map<
    string,
    {
      archive: ImportPackage;
      directoryId: string;
      fingerprint: string;
      createdAt: number;
    }
  >();
  constructor(public repository: Repository) {}
  async operations(limit: number) {
    return (await this.repository.operations())
      .slice()
      .reverse()
      .slice(0, limit);
  }
  async recordOperation(operation: Omit<Operation, "id" | "createdAt">) {
    await this.repository.appendOperation(operation);
  }
  exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => {});
    return result;
  }
  async directories() {
    const state = await this.repository.read();
    return Promise.all(
      state.directories.map(async (d) => {
        try {
          if (
            (await fs.realpath(d.path)) !== d.path ||
            !(await fs.stat(d.path)).isDirectory()
          )
            throw Error("目录已改变");
          await fs.access(d.path, fs.constants.R_OK | fs.constants.X_OK);
          return {
            ...d,
            directoryId: hash(d.path),
            available: true,
            error: undefined,
          };
        } catch {
          return {
            ...d,
            directoryId: hash(d.path),
            available: false,
            error: "目录不存在或不可读取",
          };
        }
      }),
    );
  }
  async register(input: string) {
    return this.exclusive(async () => {
      const expanded =
        input === "~"
          ? os.homedir()
          : input.startsWith("~/")
            ? path.join(os.homedir(), input.slice(2))
            : input;
      let real: string;
      try {
        real = await fs.realpath(path.resolve(expanded));
        if (!(await fs.stat(real)).isDirectory()) throw Error();
        await fs.access(real, fs.constants.R_OK | fs.constants.X_OK);
      } catch {
        throw new Failure("DIRECTORY_UNAVAILABLE", "目标不是可读取的目录");
      }
      const state = await this.repository.read();
      if (
        state.directories.some(
          (d) => inside(d.path, real) || inside(real, d.path),
        )
      )
        throw new Failure(
          "DIRECTORY_DUPLICATE_OR_OVERLAP",
          "目录与现有登记重复或重叠",
        );
      state.directories.push({ path: real, enabled: true });
      await this.repository.write(state);
      return { path: real, directoryId: hash(real), available: true };
    });
  }
  async remove(id: string) {
    return this.exclusive(async () => {
      const state = await this.repository.read();
      const removed = state.directories.find((d) => hash(d.path) === id);
      state.directories = state.directories.filter((d) => hash(d.path) !== id);
      for (const [skillKey, directoryId] of Object.entries(
        state.defaultDirectories || {},
      )) {
        if (directoryId === id) {
          delete state.defaultDirectories![skillKey];
          delete state.syncFingerprints![skillKey];
        }
      }
      await this.repository.write(state);
      if (removed)
        await this.recordOperation({
          operation: "delete",
          directoryId: id,
          path: removed.path,
          status: "success",
          message: "移除目录登记，未删除磁盘文件",
        });
      return {};
    });
  }
  async scan() {
    const skills: any[] = [],
      errors: any[] = [];
    const scanSkill = async (
      directory: any,
      candidate: string,
      directoryName: string | null,
      isRootSkill: boolean,
    ) => {
      const record: any = {
        skillId: hash(candidate),
        realPath: candidate,
        directoryName,
        isRootSkill,
        name: directoryName || "",
        description: "",
        sourceDirectoryPath: directory.path,
        directoryId: directory.directoryId,
        fileStatus: "normal",
        modifiedAt: null,
      };
      try {
        const real = await authorize(directory.path, candidate);
        if (!(await fs.stat(real)).isDirectory()) return;
        const file = path.join(real, "SKILL.md");
        try {
          await fs.lstat(file);
        } catch (e: any) {
          if (e.code === "ENOENT") return;
          throw e;
        }
        record.skillId = hash(real);
        record.realPath = real;
        const safeFile = await authorize(directory.path, file);
        if (!(await fs.stat(safeFile)).isFile())
          throw Error("SKILL.md 不是普通文件");
        const content = await fs.readFile(safeFile, "utf8");
        record.modifiedAt = (await fs.stat(safeFile)).mtime.toISOString();
        record.fingerprint = hash(content);
        const diag = diagnoseSkill(content, 0);
        record.charCount = diag.charCount;
        record.estimatedTokens = diag.estimatedTokens;
        record.diagnosticStatus = diag.status;
        if (/^---\r?\n/.test(content)) {
          const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
          if (!match) throw Error("YAML front matter 缺少结束标记");
          const metadata = YAML.parse(match[1]);
          if (metadata && typeof metadata === "object") {
            if (typeof metadata.name === "string" && metadata.name)
              record.name = metadata.name;
            if (typeof metadata.description === "string")
              record.description = metadata.description;
          }
        }
        if (isRootSkill && !record.name)
          throw Error("根 Skill 缺少 front matter name");
      } catch (e: any) {
        record.fileStatus = "invalid";
        record.parseError = {
          code: e.code || "SKILL_INVALID",
          message: e.message,
        };
      }
      if (!skills.some((s) => s.skillId === record.skillId))
        skills.push(record);
    };
    for (const directory of await this.directories()) {
      if (!directory.available) {
        errors.push({ path: directory.path, message: directory.error });
        continue;
      }
      const rootFile = path.join(directory.path, "SKILL.md");
      if ((await fs.lstat(rootFile).catch(() => undefined))?.isFile())
        await scanSkill(directory, directory.path, null, true);
      let entries;
      try {
        entries = await fs.readdir(directory.path, { withFileTypes: true });
      } catch {
        errors.push({ path: directory.path, message: "无法扫描目录" });
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const candidate = path.join(directory.path, entry.name);
        await scanSkill(directory, candidate, entry.name, false);
      }
    }
    return { skills, errors };
  }
  private unifiedKey(skill: any) {
    return skill.name || skill.directoryName || `root:${skill.directoryId}`;
  }
  async unifiedSkills() {
    const scanned = await this.scan();
    const state = await this.repository.read();
    const groups = new Map<string, any>();
    for (const instance of scanned.skills) {
      const key = this.unifiedKey(instance);
      const group = groups.get(key);
      if (group) {
        group.instances.push(instance);
        if (!group.description && instance.description)
          group.description = instance.description;
        if (
          instance.modifiedAt &&
          (!group.modifiedAt || instance.modifiedAt > group.modifiedAt)
        )
          group.modifiedAt = instance.modifiedAt;
        continue;
      }
      groups.set(key, {
        ...instance,
        skillId: hash(key),
        unifiedKey: key,
        instances: [instance],
      });
    }
    const allTags = new Set<string>();
    const unifiedList = [...groups.values()].map((group) => {
      const defaultDirectoryId = state.defaultDirectories?.[group.unifiedKey];
      const defaultInstance = group.instances.find(
        (instance: any) => instance.directoryId === defaultDirectoryId,
      );
      const primary = defaultInstance || group.instances[0];
      const rawMeta = state.skills?.[group.unifiedKey] as
        SkillMetaRecord | undefined;
      const favorite = Boolean(
        rawMeta && typeof rawMeta === "object" && rawMeta.favorite,
      );
      const tags =
        rawMeta && typeof rawMeta === "object" && Array.isArray(rawMeta.tags)
          ? rawMeta.tags.filter(
              (t): t is string => typeof t === "string" && t.trim().length > 0,
            )
          : [];
      for (const tag of tags) allTags.add(tag);
      return {
        ...group,
        ...primary,
        skillId: group.skillId,
        unifiedKey: group.unifiedKey,
        instances: group.instances,
        defaultDirectoryId,
        defaultInstance: defaultInstance || null,
        favorite,
        tags,
      };
    });
    return {
      skills: unifiedList,
      availableTags: [...allTags].sort((a, b) => a.localeCompare(b)),
      errors: scanned.errors,
    };
  }
  private async unifiedById(id: string) {
    return (await this.unifiedSkills()).skills.find(
      (skill) => skill.skillId === id,
    );
  }
  private async selectedExport(skillIds: string[]) {
    const skills = (await this.unifiedSkills()).skills;
    const directories = await this.directories();
    const sources = skillIds.map((id) => {
      const skill = skills.find((item) => item.skillId === id);
      if (!skill)
        throw new Failure("SKILL_NOT_FOUND", "Skill 不存在，请刷新列表", 404);
      const directory = directories.find(
        (item) => item.directoryId === skill.directoryId && item.available,
      );
      if (!directory)
        throw new Failure("DIRECTORY_UNAVAILABLE", "Skill 来源目录不可用");
      return {
        name: skill.name,
        directoryName: skill.directoryName,
        realPath: skill.realPath,
        rootPath: directory.path,
      };
    });
    return prepareExport(sources);
  }
  async exportPreview(skillIds: string[]) {
    const prepared = await this.selectedExport(skillIds);
    return {
      files: prepared.files.map((file) => ({
        path: file.path,
        size: file.data.byteLength,
      })),
      excluded: prepared.omitted,
      fingerprint: prepared.fingerprint,
      totalBytes: prepared.totalBytes,
      skillCount: prepared.skillCount,
    };
  }
  async exportZip(skillIds: string[], expectedFingerprint: string) {
    const prepared = await this.selectedExport(skillIds);
    if (prepared.fingerprint !== expectedFingerprint)
      throw new Failure("CONFLICT", "Skill 文件已改变，请重新预览后导出", 409);
    return makeExportZip(prepared);
  }
  private async importContext(archive: ImportPackage, directoryId: string) {
    const directory = (await this.directories()).find(
      (item) => item.directoryId === directoryId && item.available,
    );
    if (!directory)
      throw new Failure("DIRECTORY_UNAVAILABLE", "请选择可用的已登记目标目录");
    const items = [];
    for (const skill of archive.skills) {
      const {
        tree: _tree,
        fingerprint,
        ...item
      } = await inspectImportTarget(directory.path, skill);
      items.push({
        ...item,
        fingerprint,
        content: skill.files
          .find((file) => file.path === "SKILL.md")!
          .data.toString("utf8"),
        files: skill.files.map((file) => ({
          path: file.path,
          size: file.data.length,
        })),
      });
    }
    return {
      directory,
      items,
      fingerprint: hash(JSON.stringify([directory.directoryId, items])),
    };
  }
  async importPreview(bytes: Buffer, directoryId: string) {
    return this.exclusive(async () => {
      const archive = readImportPackage(bytes);
      const context = await this.importContext(archive, directoryId);
      for (const [id, pending] of this.pendingImports) {
        if (Date.now() - pending.createdAt > 15 * 60 * 1000)
          this.pendingImports.delete(id);
      }
      const importId = randomUUID();
      this.pendingImports.set(importId, {
        archive,
        directoryId,
        fingerprint: context.fingerprint,
        createdAt: Date.now(),
      });
      setTimeout(
        () => this.pendingImports.delete(importId),
        15 * 60 * 1000,
      ).unref();
      while (
        this.pendingImports.size > 2 ||
        [...this.pendingImports.values()].reduce(
          (sum, pending) => sum + pending.archive.totalBytes,
          0,
        ) >
          100 * 1024 * 1024
      ) {
        this.pendingImports.delete(this.pendingImports.keys().next().value!);
      }
      return {
        importId,
        fingerprint: context.fingerprint,
        totalBytes: archive.totalBytes,
        items: context.items.map(
          ({ fingerprint: _fingerprint, ...item }) => item,
        ),
      };
    });
  }
  async importSkills(input: {
    importId: string;
    expectedFingerprint: string;
    decisions: {
      directoryName: string;
      action: "install" | "overwrite" | "skip";
    }[];
  }) {
    return this.exclusive(async () => {
      const pending = this.pendingImports.get(input.importId);
      if (!pending || Date.now() - pending.createdAt > 15 * 60 * 1000) {
        this.pendingImports.delete(input.importId);
        throw new Failure(
          "IMPORT_EXPIRED",
          "导入预览已过期，请重新选择分享包并预览",
          410,
        );
      }
      const context = await this.importContext(
        pending.archive,
        pending.directoryId,
      );
      if (
        input.expectedFingerprint !== pending.fingerprint ||
        context.fingerprint !== pending.fingerprint
      )
        throw new Failure("CONFLICT", "目标目录已改变，请重新预览后导入", 409);
      const decisions = new Map(
        input.decisions.map((item) => [item.directoryName, item.action]),
      );
      if (
        decisions.size !== input.decisions.length ||
        decisions.size !== context.items.length ||
        context.items.some((item) => !decisions.has(item.directoryName))
      )
        throw new Failure("VALIDATION_ERROR", "请为每个 Skill 选择导入或跳过");
      for (const item of context.items) {
        const action = decisions.get(item.directoryName)!;
        if (
          (item.conflict && action === "install") ||
          (action === "overwrite" && !item.canOverwrite)
        )
          throw new Failure(
            "IMPORT_DECISION_REQUIRED",
            "目标 Skill 已存在或不可覆盖，请选择跳过或允许的覆盖方式",
            409,
          );
      }
      await this.repository.read();
      await this.repository.operations();
      const results = [];
      for (const skill of pending.archive.skills) {
        const action = decisions.get(skill.directoryName)!;
        const item = context.items.find(
          (candidate) => candidate.directoryName === skill.directoryName,
        )!;
        let status: "success" | "skipped" | "failed" =
          action === "skip" ? "skipped" : "success";
        let message = action === "skip" ? "已跳过" : "已导入";
        let errorCode: string | undefined;
        if (action !== "skip") {
          try {
            const target = await inspectImportTarget(
              context.directory.path,
              skill,
            );
            if (
              target.fingerprint !== item.fingerprint ||
              target.targetPath !== item.targetPath
            )
              throw new Failure("CONFLICT", "目标 Skill 已改变，请重新预览");
            await installImportedSkill(context.directory.path, skill, target);
          } catch (error: any) {
            status = "failed";
            message = error.message;
            errorCode = error.code || "IO_ERROR";
          }
        }
        try {
          await this.recordOperation({
            operation: "import",
            skillId: hash(skill.name),
            directoryId: pending.directoryId,
            path: item.targetPath,
            status,
            errorCode,
            message,
          });
        } catch {
          message += "；操作记录保存失败";
        }
        results.push({
          directoryName: skill.directoryName,
          name: skill.name,
          targetPath: item.targetPath,
          status,
          message,
          ...(errorCode ? { errorCode } : {}),
        });
      }
      this.pendingImports.delete(input.importId);
      return { results };
    });
  }
  async setDefaultDirectory(skillId: string, directoryId: string | null) {
    return this.exclusive(async () => {
      const skill = await this.unifiedById(skillId);
      if (!skill)
        throw new Failure("SKILL_NOT_FOUND", "Skill 不存在，请刷新列表", 404);
      const state = await this.repository.read();
      if (directoryId === null) {
        delete state.defaultDirectories![skill.unifiedKey];
        delete state.syncFingerprints![skill.unifiedKey];
      } else {
        const directory = (await this.directories()).find(
          (item) => item.directoryId === directoryId && item.available,
        );
        if (!directory)
          throw new Failure("DIRECTORY_UNAVAILABLE", "默认目录不可用");
        if (
          !skill.instances.some(
            (instance: any) => instance.directoryId === directoryId,
          )
        )
          throw new Failure(
            "SKILL_NOT_FOUND",
            "默认目录中不存在这个 Skill",
            404,
          );
        state.defaultDirectories![skill.unifiedKey] = directoryId;
        state.syncFingerprints![skill.unifiedKey] = Object.fromEntries(
          skill.instances.map((instance: any) => [
            instance.directoryId,
            instance.fingerprint,
          ]),
        );
      }
      await this.repository.write(state);
      return { defaultDirectoryId: directoryId };
    });
  }
  async locate(id: string) {
    const scanned = await this.scan();
    let record = scanned.skills.find((s) => s.skillId === id);
    if (!record) {
      const unified = (await this.unifiedSkills()).skills.find(
        (skill) => skill.skillId === id,
      );
      record = unified?.defaultInstance || unified?.instances?.[0];
    }
    if (!record)
      throw new Failure("SKILL_NOT_FOUND", "Skill 不存在，请刷新列表", 404);
    const directory = (await this.directories()).find(
      (d) => d.path === record.sourceDirectoryPath && d.available,
    );
    if (!directory)
      throw new Failure("DIRECTORY_UNAVAILABLE", "登记目录不可用");
    await authorize(directory.path, record.realPath);
    const file = await authorize(
      directory.path,
      path.join(record.realPath, "SKILL.md"),
    );
    return { record, file };
  }
  private async scanAuxiliaryFiles(
    skillRealPath: string,
    isRootSkill: boolean,
  ): Promise<AuxiliaryFileEntry[]> {
    if (isRootSkill) return [];
    const results: AuxiliaryFileEntry[] = [];
    const walk = async (currentDir: string, prefix: string) => {
      if (results.length >= 200) return;
      let entries;
      try {
        entries = await fs.readdir(currentDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (results.length >= 200) break;
        if (AUX_SKIP_NAMES.has(entry.name) || entry.isSymbolicLink()) continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (!prefix && entry.name === "SKILL.md") continue;
        const abs = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          await walk(abs, rel);
        } else if (entry.isFile()) {
          try {
            const safe = await authorize(skillRealPath, abs);
            const stat = await fs.stat(safe);
            results.push({
              relativePath: rel,
              size: stat.size,
              modifiedAt: stat.mtime.toISOString(),
              category: classifyAuxFile(rel),
            });
          } catch {
            // 忽略越界或不可读文件
          }
        }
      }
    };
    await walk(skillRealPath, "");
    return results;
  }
  async resolveOpenTarget(id: string, relativePath?: string): Promise<string> {
    const { record, file } = await this.locate(id);
    if (!relativePath) {
      return file;
    }
    if (record.isRootSkill) {
      throw new Failure(
        "AUX_NOT_AVAILABLE",
        "根 Skill 不支持打开同目录辅助文件",
      );
    }
    const cleaned = relativePath.replace(/\\/g, "/").trim();
    if (
      !cleaned ||
      cleaned.startsWith("/") ||
      cleaned.includes("\0") ||
      cleaned
        .split("/")
        .some((part) => part === "" || part === "." || part === "..")
    ) {
      throw new Failure("PATH_NOT_ALLOWED", "非法的辅助文件路径");
    }
    const target = path.resolve(record.realPath, cleaned);
    if (!inside(record.realPath, target)) {
      throw new Failure("PATH_NOT_ALLOWED", "路径超出 Skill 目录边界");
    }
    const stat = await fs.lstat(target).catch((e: any) => {
      if (e.code === "ENOENT")
        throw new Failure("FILE_NOT_FOUND", "辅助文件不存在", 404);
      throw e;
    });
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Failure("PATH_NOT_ALLOWED", "仅允许打开普通辅助文件");
    }
    return authorize(record.realPath, target);
  }
  async readAuxiliaryFile(id: string, relativePath: string) {
    const { record } = await this.locate(id);
    if (record.isRootSkill) {
      throw new Failure(
        "AUX_NOT_AVAILABLE",
        "根 Skill 不支持浏览同目录辅助文件",
      );
    }
    const cleaned = relativePath.replace(/\\/g, "/").trim();
    if (
      !cleaned ||
      cleaned.startsWith("/") ||
      cleaned.includes("\0") ||
      cleaned
        .split("/")
        .some((part) => part === "" || part === "." || part === "..")
    ) {
      throw new Failure("PATH_NOT_ALLOWED", "非法的辅助文件路径");
    }
    if (cleaned === "SKILL.md") {
      throw new Failure("PATH_NOT_ALLOWED", "请直接通过编辑器查看 SKILL.md");
    }
    const target = path.resolve(record.realPath, cleaned);
    if (!inside(record.realPath, target)) {
      throw new Failure("PATH_NOT_ALLOWED", "路径超出 Skill 目录边界");
    }
    const stat = await fs.lstat(target).catch((e: any) => {
      if (e.code === "ENOENT")
        throw new Failure("FILE_NOT_FOUND", "辅助文件不存在", 404);
      throw e;
    });
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Failure("PATH_NOT_ALLOWED", "仅允许读取普通辅助文件");
    }
    const safe = await authorize(record.realPath, target);
    const maxBytes = 512 * 1024;
    if (stat.size > maxBytes) {
      return {
        relativePath: cleaned,
        size: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        isBinary: false,
        truncated: true,
        content: null,
        message: "文件超过 512 KB，暂不支持在线预览",
      };
    }
    const buffer = await fs.readFile(safe);
    const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
    if (sample.includes(0)) {
      return {
        relativePath: cleaned,
        size: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        isBinary: true,
        truncated: false,
        content: null,
        message: "检测到二进制文件，暂不支持文本预览",
      };
    }
    return {
      relativePath: cleaned,
      size: stat.size,
      modifiedAt: stat.mtime.toISOString(),
      isBinary: false,
      truncated: false,
      content: buffer.toString("utf8"),
    };
  }
  async updateMeta(
    skillId: string,
    input: { favorite?: boolean; tags?: string[] },
  ) {
    return this.exclusive(async () => {
      const unified = await this.unifiedById(skillId);
      if (!unified)
        throw new Failure("SKILL_NOT_FOUND", "Skill 不存在，请刷新列表", 404);
      const state = await this.repository.read();
      const prev =
        state.skills?.[unified.unifiedKey] &&
        typeof state.skills[unified.unifiedKey] === "object"
          ? (state.skills[unified.unifiedKey] as SkillMetaRecord)
          : {};
      const next: SkillMetaRecord = { ...prev };
      if (input.favorite !== undefined) {
        next.favorite = Boolean(input.favorite);
      }
      if (input.tags !== undefined) {
        const cleaned: string[] = [];
        for (const raw of input.tags) {
          const tag = raw.trim();
          if (!tag || tag.length > 32) continue;
          if (!cleaned.includes(tag)) cleaned.push(tag);
          if (cleaned.length >= 20) break;
        }
        next.tags = cleaned;
      }
      state.skills[unified.unifiedKey] = next;
      await this.repository.write(state);
      await this.recordOperation({
        operation: "meta_update",
        skillId: unified.skillId,
        path: unified.realPath,
        status: "success",
        message: `更新元信息（收藏：${next.favorite ? "是" : "否"}，标签：${(next.tags || []).join(", ") || "无"}）`,
      });
      return {
        skillId: unified.skillId,
        favorite: Boolean(next.favorite),
        tags: next.tags || [],
      };
    });
  }
  private backupBucketKey(unified: any, record: any) {
    return unified?.unifiedKey || this.unifiedKey(record);
  }
  async listBackups(id: string) {
    const unified = await this.unifiedById(id);
    const { record } = await this.locate(id);
    const key = this.backupBucketKey(unified, record);
    return { backups: await this.repository.listBackups("skills", key) };
  }
  async readBackup(id: string, backupId: string) {
    const unified = await this.unifiedById(id);
    const { record } = await this.locate(id);
    const key = this.backupBucketKey(unified, record);
    return this.repository.readBackup("skills", key, backupId);
  }
  async restoreBackup(
    id: string,
    backupId: string,
    expectedFingerprint: string,
    force = false,
  ) {
    return this.exclusive(async () => {
      let file = "";
      try {
        const unified = await this.unifiedById(id);
        const located = await this.locate(id);
        file = located.file;
        const primaryRecord = located.record;
        const key = this.backupBucketKey(unified, primaryRecord);
        const entry = await this.repository.readBackup("skills", key, backupId);
        const current = await fs.readFile(file, "utf8");
        if (!force && hash(current) !== expectedFingerprint) {
          throw new Failure(
            "CONFLICT",
            "SKILL.md 已被外部修改，请确认是否仍要从备份恢复",
            409,
          );
        }
        if (current !== entry.content) {
          await this.repository.createBackup("skills", key, current, file, 10);
          await atomicWrite(file, entry.content);
        }
        await this.recordOperation({
          operation: "restore",
          skillId: id,
          path: file,
          status: "success",
          message: `从备份 ${backupId} 恢复 SKILL.md`,
        });
        const sync =
          unified?.defaultDirectoryId === primaryRecord.directoryId
            ? await this.syncCopies(unified, primaryRecord, entry.content)
            : [];
        const backups = await this.repository.listBackups("skills", key);
        const auxFiles = await this.scanAuxiliaryFiles(
          primaryRecord.realPath,
          Boolean(primaryRecord.isRootSkill),
        );
        return {
          content: entry.content,
          fingerprint: hash(entry.content),
          sync,
          backups,
          diagnostics: diagnoseSkill(entry.content, auxFiles.length),
        };
      } catch (error: any) {
        await this.recordOperation({
          operation: "restore",
          skillId: id,
          path: file || undefined,
          status: "failed",
          errorCode: error.code || "IO_ERROR",
          message: error.message,
        });
        throw error;
      }
    });
  }
  async detail(id: string) {
    const unified = await this.unifiedById(id);
    const { record, file } = await this.locate(id);
    const content = await fs.readFile(file, "utf8");
    const fingerprint = hash(content);
    const primary = unified || record;
    const instances = unified?.instances || [record];
    const directories = await this.directories();
    const auxiliaryFiles = await this.scanAuxiliaryFiles(
      record.realPath,
      Boolean(record.isRootSkill),
    );
    const diagnostics = diagnoseSkill(content, auxiliaryFiles.length);
    const backups = await this.repository.listBackups(
      "skills",
      this.backupBucketKey(unified, record),
    );
    const directoryUsages = await Promise.all(
      directories.map(async (directory) => {
        const instance = instances.find(
          (item: any) => item.directoryId === directory.directoryId,
        );
        const skillPath = path.join(
          instance?.realPath ||
            path.join(directory.path, primary.directoryName || ""),
          "SKILL.md",
        );
        let status = instance ? "installed" : "missing";
        if (!directory.available) status = "unavailable";
        else if (instance && unified?.defaultInstance) {
          if (instance.directoryId === unified.defaultDirectoryId)
            status = "primary";
          else if (instance.fingerprint)
            status =
              instance.fingerprint === fingerprint ? "synced" : "conflict";
        }
        return {
          directoryId: directory.directoryId,
          path: directory.path,
          skillPath,
          status,
          instance: instance || null,
        };
      }),
    );
    return {
      ...primary,
      content,
      fingerprint,
      instances,
      defaultDirectoryId: unified?.defaultDirectoryId,
      defaultInstance: unified?.defaultInstance || null,
      favorite: Boolean(unified?.favorite),
      tags: unified?.tags || [],
      auxiliaryFiles,
      diagnostics,
      backups,
      directoryUsages,
    };
  }
  async syncFromPrimary(
    id: string,
    input: {
      targetDirectoryId: string;
      primaryDirectoryId: string;
      expectedTargetFingerprint: string;
      expectedPrimaryFingerprint: string;
    },
  ) {
    return this.exclusive(async () => {
      const skill = await this.unifiedById(id);
      if (!skill)
        throw new Failure("SKILL_NOT_FOUND", "Skill 不存在，请刷新列表", 404);
      const primary = skill.defaultInstance;
      if (!primary || primary.directoryId !== input.primaryDirectoryId)
        throw new Failure(
          "SYNC_PRIMARY_CHANGED",
          "主目录已变化，请刷新后重试",
          409,
        );
      const target = skill.instances.find(
        (instance: any) => instance.directoryId === input.targetDirectoryId,
      );
      if (!target || target.directoryId === primary.directoryId)
        throw new Failure("SYNC_TARGET_INVALID", "请选择该 Skill 的副本目录");

      const state = await this.repository.read();
      const [primaryFile, targetFile] = await Promise.all([
        authorize(
          primary.sourceDirectoryPath,
          path.join(primary.realPath, "SKILL.md"),
        ),
        authorize(
          target.sourceDirectoryPath,
          path.join(target.realPath, "SKILL.md"),
        ),
      ]);
      const [primaryContent, targetContent] = await Promise.all([
        fs.readFile(primaryFile, "utf8"),
        fs.readFile(targetFile, "utf8"),
      ]);
      const fingerprint = hash(primaryContent);
      if (
        fingerprint !== input.expectedPrimaryFingerprint ||
        hash(targetContent) !== input.expectedTargetFingerprint
      )
        throw new Failure(
          "SYNC_CONTENT_CHANGED",
          "主文件或副本已变化，请刷新后重试",
          409,
        );

      if (targetContent !== primaryContent)
        await atomicWrite(targetFile, primaryContent);
      state.syncFingerprints![skill.unifiedKey] = {
        ...state.syncFingerprints![skill.unifiedKey],
        [primary.directoryId]: fingerprint,
        [target.directoryId]: fingerprint,
      };
      await this.repository.write(state);
      await this.recordOperation({
        operation: "sync",
        skillId: id,
        directoryId: target.directoryId,
        path: targetFile,
        status: "success",
        message: `已从主目录 ${primaryFile} 同步到副本`,
      });
      return { fingerprint };
    });
  }
  private withDescription(content: string, description: string) {
    const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!match)
      throw new Failure(
        "SKILL_INVALID",
        "SKILL.md 缺少可编辑的 YAML front matter",
      );
    const metadata = YAML.parse(match[1]);
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata))
      throw new Failure(
        "SKILL_INVALID",
        "SKILL.md 的 YAML front matter 格式无效",
      );
    metadata.description = description;
    return `---\n${YAML.stringify(metadata)}---\n${content.slice(match[0].length)}`;
  }
  async save(
    id: string,
    content: string,
    expected: string,
    force: boolean,
    description?: string,
  ) {
    return this.exclusive(async () => {
      let file = "";
      try {
        const unified = await this.unifiedById(id);
        const located = await this.locate(id);
        file = located.file;
        const primaryRecord = located.record;
        const current = await fs.readFile(file, "utf8");
        if (!force && hash(current) !== expected)
          throw new Failure(
            "CONFLICT",
            "SKILL.md 已被外部修改，草稿已保留",
            409,
          );
        if (description !== undefined)
          content = this.withDescription(content, description);
        const backupKey = this.backupBucketKey(unified, primaryRecord);
        let backup = null;
        if (current !== content) {
          backup = await this.repository.createBackup(
            "skills",
            backupKey,
            current,
            file,
            10,
          );
        }
        await atomicWrite(file, content);
        await this.recordOperation({
          operation: "update",
          skillId: id,
          path: file,
          status: "success",
        });
        const sync =
          unified?.defaultDirectoryId === primaryRecord.directoryId
            ? await this.syncCopies(unified, primaryRecord, content)
            : [];
        const backups = await this.repository.listBackups("skills", backupKey);
        const auxFiles = await this.scanAuxiliaryFiles(
          primaryRecord.realPath,
          Boolean(primaryRecord.isRootSkill),
        );
        return {
          fingerprint: hash(content),
          sync,
          backup,
          backups,
          diagnostics: diagnoseSkill(content, auxFiles.length),
        };
      } catch (error: any) {
        await this.recordOperation({
          operation: "update",
          skillId: id,
          path: file || undefined,
          status: "failed",
          errorCode: error.code || "IO_ERROR",
          message: error.message,
        });
        throw error;
      }
    });
  }
  async install(id: string, directoryId: string) {
    return this.exclusive(async () => {
      const unified = await this.unifiedById(id);
      if (!unified)
        throw new Failure("SKILL_NOT_FOUND", "Skill 不存在，请刷新列表", 404);
      const source = unified.defaultInstance || unified.instances[0];
      const directories = await this.directories();
      const targetDirectory = directories.find(
        (directory) =>
          directory.directoryId === directoryId && directory.available,
      );
      if (!targetDirectory)
        throw new Failure("DIRECTORY_UNAVAILABLE", "目标目录不可用");
      if (source.directoryId === directoryId)
        throw new Failure(
          "SKILL_PATH_EXISTS",
          "目标目录已经安装这个 Skill",
          409,
        );

      const sourceFile = path.join(source.realPath, "SKILL.md");
      const targetPath = source.directoryName
        ? path.join(targetDirectory.path, source.directoryName)
        : path.join(targetDirectory.path, "SKILL.md");
      const existing = await fs.lstat(targetPath).catch((error: any) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (existing)
        throw new Failure(
          "SKILL_PATH_EXISTS",
          "目标目录已经安装这个 Skill",
          409,
        );

      try {
        if (source.directoryName) {
          await fs.mkdir(targetPath);
          await authorize(targetDirectory.path, targetPath);
          await this.copyDirectoryContents(
            source.realPath,
            source.realPath,
            targetDirectory.path,
            targetPath,
          );
        } else {
          await authorize(targetDirectory.path, targetDirectory.path);
          await this.copyFile(sourceFile, targetPath);
        }
        const state = await this.repository.read();
        state.syncFingerprints![unified.unifiedKey] = {
          ...(state.syncFingerprints![unified.unifiedKey] || {}),
          [directoryId]: source.fingerprint,
        };
        await this.repository.write(state);
        await this.recordOperation({
          operation: "copy",
          skillId: unified.skillId,
          directoryId,
          path: targetPath,
          status: "success",
          message: "一键安装 Skill",
        });
        return { status: "installed", directoryId, targetPath };
      } catch (error: any) {
        if (source.directoryName)
          await fs.rm(targetPath, { recursive: true, force: true });
        await this.recordOperation({
          operation: "copy",
          skillId: unified.skillId,
          directoryId,
          path: targetPath,
          status: "failed",
          errorCode: error.code || "IO_ERROR",
          message: error.message,
        });
        throw error;
      }
    });
  }
  private async syncCopies(unified: any, primary: any, content: string) {
    const state = await this.repository.read();
    const expected: Record<string, string> =
      state.syncFingerprints?.[unified.unifiedKey] || {};
    const primaryFingerprint = hash(content);
    const fingerprints: Record<string, string> = {
      ...expected,
      [primary.directoryId]: primaryFingerprint,
    };
    const results: any[] = [];
    for (const instance of unified.instances) {
      if (instance.skillId === primary.skillId) continue;
      const targetFile = path.join(instance.realPath, "SKILL.md");
      try {
        const fingerprint = hash(await fs.readFile(targetFile, "utf8"));
        if (
          (expected[instance.directoryId] &&
            fingerprint !== expected[instance.directoryId]) ||
          (!expected[instance.directoryId] &&
            fingerprint !== primaryFingerprint)
        ) {
          results.push({
            directoryId: instance.directoryId,
            path: targetFile,
            status: "conflict",
            fingerprint,
            message: "副本已被外部修改，未覆盖",
          });
          await this.recordOperation({
            operation: "sync",
            skillId: unified.skillId,
            directoryId: instance.directoryId,
            path: targetFile,
            status: "failed",
            errorCode: "CONFLICT",
            message: "副本已被外部修改，未覆盖",
          });
          continue;
        }
        await atomicWrite(targetFile, content);
        fingerprints[instance.directoryId] = primaryFingerprint;
        results.push({
          directoryId: instance.directoryId,
          path: targetFile,
          status: "synced",
        });
        await this.recordOperation({
          operation: "sync",
          skillId: unified.skillId,
          directoryId: instance.directoryId,
          path: targetFile,
          status: "success",
        });
      } catch (error: any) {
        results.push({
          directoryId: instance.directoryId,
          path: targetFile,
          status: "failed",
          message: error.message,
        });
        await this.recordOperation({
          operation: "sync",
          skillId: unified.skillId,
          directoryId: instance.directoryId,
          path: targetFile,
          status: "failed",
          errorCode: error.code || "IO_ERROR",
          message: error.message,
        });
      }
    }
    state.syncFingerprints![unified.unifiedKey] = fingerprints;
    await this.repository.write(state);
    return results;
  }
  async create(input: {
    targetDirectoryIds: string[];
    directoryName: string;
    content?: string;
    name?: string;
    description?: string;
    whenToUse?: string;
    instructions?: string;
  }) {
    return this.exclusive(async () => {
      const directories = await this.directories();
      const targets = [...new Set(input.targetDirectoryIds)].map(
        (directoryId) => {
          const directory = directories.find(
            (item) => item.directoryId === directoryId && item.available,
          );
          if (!directory)
            throw new Failure("DIRECTORY_UNAVAILABLE", "目标登记目录不可用");
          return {
            directory,
            target: path.join(directory.path, input.directoryName),
          };
        },
      );
      const content =
        input.content ??
        `---\n${YAML.stringify({ name: input.name, description: input.description })}---\n\n## When to use\n\n${input.whenToUse}\n\n## Instructions\n\n${input.instructions}\n`;
      const created: typeof targets = [];
      let failedTarget: (typeof targets)[number] | undefined;
      try {
        for (const target of targets) {
          failedTarget = target;
          await fs.mkdir(target.target);
          created.push(target);
          await authorize(target.directory.path, target.target);
          await atomicWrite(path.join(target.target, "SKILL.md"), content);
        }
      } catch (error: any) {
        for (const target of created) {
          await fs.rm(target.target, { recursive: true, force: true });
          await this.recordOperation({
            operation: "create",
            skillId: hash(target.target),
            directoryId: target.directory.directoryId,
            path: target.target,
            status: "rolled_back",
            message: "多目录创建失败，已回滚",
          });
        }
        const failure =
          error.code === "EEXIST"
            ? new Failure("SKILL_PATH_EXISTS", "目标目录已存在，不能覆盖", 409)
            : error;
        await this.recordOperation({
          operation: "create",
          directoryId: failedTarget?.directory.directoryId,
          path: failedTarget?.target,
          status: "failed",
          errorCode: failure.code || "IO_ERROR",
          message: failure.message,
        });
        throw failure;
      }
      for (const target of created) {
        await this.recordOperation({
          operation: "create",
          skillId: hash(target.target),
          directoryId: target.directory.directoryId,
          path: target.target,
          status: "success",
        });
      }
      return {
        skillId: created[0] && hash(created[0].target),
        skillIds: created.map((target) => hash(target.target)),
      };
    });
  }
  private async copyContext(skillIds: string[], targetDirectoryIds: string[]) {
    const sources = [] as Awaited<ReturnType<Manager["locate"]>>[];
    for (const skillId of [...new Set(skillIds)])
      sources.push(await this.locate(skillId));
    const sourceDirectoryPath = sources[0]?.record.sourceDirectoryPath;
    if (!sourceDirectoryPath)
      throw new Failure("SKILL_NOT_FOUND", "至少选择一个 Skill", 404);
    if (
      sources.some(
        (source) => source.record.sourceDirectoryPath !== sourceDirectoryPath,
      )
    )
      throw new Failure(
        "COPY_SOURCE_MISMATCH",
        "一次只能复制同一来源目录的 Skill",
      );
    const directories = await this.directories();
    const targets = [...new Set(targetDirectoryIds)].map((directoryId) => {
      const directory = directories.find(
        (item) => item.directoryId === directoryId && item.available,
      );
      if (!directory)
        throw new Failure("DIRECTORY_UNAVAILABLE", "目标登记目录不可用");
      return directory;
    });
    return { sources, targets };
  }
  async copyPreview(input: {
    skillIds: string[];
    targetDirectoryIds: string[];
  }) {
    const { sources, targets } = await this.copyContext(
      input.skillIds,
      input.targetDirectoryIds,
    );
    const items = [] as any[];
    for (const source of sources) {
      for (const directory of targets) {
        const target = path.join(directory.path, source.record.directoryName);
        const stat = await fs.lstat(target).catch((error: any) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (stat) await authorize(directory.path, target);
        items.push({
          skillId: hash(this.unifiedKey(source.record)),
          targetDirectoryId: directory.directoryId,
          targetPath: target,
          conflict: Boolean(stat),
        });
      }
    }
    return { items };
  }
  private async copyFile(source: string, target: string) {
    const targetStat = await fs.lstat(target).catch((error: any) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (targetStat?.isSymbolicLink())
      throw new Failure("PATH_NOT_ALLOWED", "目标文件不允许使用符号链接");
    await atomicWrite(target, await fs.readFile(source));
  }
  private async copyDirectoryContents(
    sourceRoot: string,
    source: string,
    targetRoot: string,
    target: string,
  ) {
    for (const entry of await fs.readdir(source, { withFileTypes: true })) {
      if (entry.isSymbolicLink())
        throw new Failure("PATH_NOT_ALLOWED", "Skill 内不允许复制符号链接");
      const sourcePath = path.join(source, entry.name);
      const targetPath = path.join(target, entry.name);
      if (entry.isDirectory()) {
        await fs.mkdir(targetPath, { recursive: true });
        await authorize(targetRoot, targetPath);
        await this.copyDirectoryContents(
          sourceRoot,
          sourcePath,
          targetRoot,
          targetPath,
        );
      } else if (entry.isFile()) {
        await this.copyFile(sourcePath, targetPath);
      }
    }
  }
  async copy(input: {
    skillIds: string[];
    targetDirectoryIds: string[];
    mode: "skill_md_only" | "full_directory";
    decisions: {
      skillId: string;
      targetDirectoryId: string;
      action: "skip" | "overwrite" | "cancel";
    }[];
  }) {
    return this.exclusive(async () => {
      const { sources, targets } = await this.copyContext(
        input.skillIds,
        input.targetDirectoryIds,
      );
      const decisions = new Map(
        input.decisions.map((item) => [
          `${item.skillId}:${item.targetDirectoryId}`,
          item.action,
        ]),
      );
      const results: any[] = [];
      for (const source of sources) {
        for (const directory of targets) {
          const target = path.join(directory.path, source.record.directoryName);
          const unifiedSkillId = hash(this.unifiedKey(source.record));
          const key = `${unifiedSkillId}:${directory.directoryId}`;
          let status: "success" | "failed" | "skipped" | "cancelled" =
            "success";
          let errorCode: string | undefined;
          let message: string | undefined;
          try {
            const existing = await fs.lstat(target).catch((error: any) => {
              if (error.code === "ENOENT") return undefined;
              throw error;
            });
            const decision = decisions.get(key);
            if (existing) {
              await authorize(directory.path, target);
              if (decision === "skip") {
                status = "skipped";
                message = "目标 Skill 已存在，已跳过";
              } else if (decision === "cancel") {
                status = "cancelled";
                message = "目标 Skill 已存在，已取消";
              } else if (decision !== "overwrite") {
                throw new Failure(
                  "COPY_DECISION_REQUIRED",
                  "目标 Skill 已存在，请选择处理方式",
                );
              }
            }
            if (status === "success") {
              if (!existing) await fs.mkdir(target);
              await authorize(directory.path, target);
              if (!(await fs.stat(target)).isDirectory())
                throw new Failure("SKILL_PATH_EXISTS", "目标 Skill 不是目录");
              if (input.mode === "skill_md_only")
                await this.copyFile(source.file, path.join(target, "SKILL.md"));
              else
                await this.copyDirectoryContents(
                  source.record.realPath,
                  source.record.realPath,
                  directory.path,
                  target,
                );
            }
          } catch (error: any) {
            status = "failed";
            errorCode = error.code || "IO_ERROR";
            message = error.message;
          }
          const result = {
            skillId: unifiedSkillId,
            directoryId: directory.directoryId,
            targetPath: target,
            status,
            ...(message ? { message } : {}),
          };
          results.push(result);
          await this.recordOperation({
            operation: "copy",
            skillId: unifiedSkillId,
            directoryId: directory.directoryId,
            path: target,
            status,
            errorCode,
            message,
          });
        }
      }
      return { results };
    });
  }
  private async syncContext(
    sourceDirectoryId: string,
    targetDirectoryIds: string[],
  ) {
    const directories = await this.directories();
    const sourceDirectory = directories.find(
      (item) => item.directoryId === sourceDirectoryId && item.available,
    );
    if (!sourceDirectory)
      throw new Failure("DIRECTORY_UNAVAILABLE", "源登记目录不可用");
    const targets = [...new Set(targetDirectoryIds)].map((directoryId) => {
      const directory = directories.find(
        (item) => item.directoryId === directoryId && item.available,
      );
      if (!directory)
        throw new Failure("DIRECTORY_UNAVAILABLE", "目标登记目录不可用");
      if (directory.directoryId === sourceDirectory.directoryId)
        throw new Failure("SYNC_SOURCE_TARGET", "源目录不能作为同步目标");
      return directory;
    });
    const sourceSkills = (await this.scan()).skills.filter(
      (skill) => skill.directoryId === sourceDirectory.directoryId,
    );
    const targetSkills = (await this.scan()).skills;
    const match = (source: any, target: any) =>
      source.isRootSkill
        ? target.isRootSkill &&
          source.fileStatus === "normal" &&
          target.fileStatus === "normal" &&
          Boolean(source.name) &&
          source.name === target.name
        : !target.isRootSkill && source.directoryName === target.directoryName;
    return { sourceDirectory, targets, sourceSkills, targetSkills, match };
  }
  async syncPreview(input: {
    sourceDirectoryId: string;
    targetDirectoryIds: string[];
  }) {
    const { sourceSkills, targets, targetSkills, match } =
      await this.syncContext(input.sourceDirectoryId, input.targetDirectoryIds);
    const items: any[] = [];
    for (const source of sourceSkills) {
      for (const directory of targets) {
        const target = targetSkills.find(
          (candidate) =>
            candidate.directoryId === directory.directoryId &&
            match(source, candidate),
        );
        items.push({
          sourceSkillId: hash(this.unifiedKey(source)),
          targetDirectoryId: directory.directoryId,
          skillName: source.name || source.directoryName,
          targetPath: target?.realPath || null,
          match: Boolean(target),
          conflict: Boolean(target),
          ...(target
            ? { targetSkillId: target.skillId }
            : { reason: "TARGET_MISSING" }),
        });
      }
    }
    return { items };
  }
  async sync(input: {
    sourceDirectoryId: string;
    targetDirectoryIds: string[];
    decisions: {
      sourceSkillId: string;
      targetDirectoryId: string;
      action: "skip" | "overwrite" | "cancel";
    }[];
  }) {
    return this.exclusive(async () => {
      const { sourceSkills, targets, targetSkills, match } =
        await this.syncContext(
          input.sourceDirectoryId,
          input.targetDirectoryIds,
        );
      const decisions = new Map(
        input.decisions.map((item) => [
          `${item.sourceSkillId}:${item.targetDirectoryId}`,
          item.action,
        ]),
      );
      const results: any[] = [];
      for (const source of sourceSkills) {
        for (const directory of targets) {
          const targetSkill = targetSkills.find(
            (candidate) =>
              candidate.directoryId === directory.directoryId &&
              match(source, candidate),
          );
          const targetPath = targetSkill?.realPath;
          const unifiedSkillId = hash(this.unifiedKey(source));
          const key = `${unifiedSkillId}:${directory.directoryId}`;
          let status: "success" | "failed" | "skipped" | "cancelled" =
            "skipped";
          let errorCode: string | undefined;
          let message = "目标没有相同 Skill，已跳过";
          try {
            if (targetSkill && targetPath) {
              const action = decisions.get(key);
              if (action === "skip") message = "已按选择跳过";
              else if (action === "cancel") {
                status = "cancelled";
                message = "已按选择取消";
              } else if (action !== "overwrite") {
                throw new Failure(
                  "SYNC_DECISION_REQUIRED",
                  "请先选择覆盖、跳过或取消",
                );
              } else {
                const sourceFile = path.join(source.realPath, "SKILL.md");
                const targetFile = path.join(targetPath, "SKILL.md");
                if (source.isRootSkill) {
                  await this.copyFile(sourceFile, targetFile);
                } else {
                  await this.copyDirectoryContents(
                    source.realPath,
                    source.realPath,
                    directory.path,
                    targetPath,
                  );
                }
                status = "success";
                message = "同步成功";
              }
            }
          } catch (error: any) {
            status = "failed";
            errorCode = error.code || "IO_ERROR";
            message = error.message;
          }
          const result = {
            sourceSkillId: unifiedSkillId,
            directoryId: directory.directoryId,
            targetPath:
              targetPath ||
              path.join(directory.path, source.directoryName || "SKILL.md"),
            status,
            message,
          };
          results.push(result);
          await this.recordOperation({
            operation: "sync",
            skillId: unifiedSkillId,
            directoryId: directory.directoryId,
            path: result.targetPath,
            status,
            errorCode,
            message,
          });
        }
      }
      return { results };
    });
  }
}

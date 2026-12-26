import * as fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

export class Failure extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}
export const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.max(1, Math.ceil(cjk * 1.5 + other / 4));
}
export const inside = (root: string, candidate: string) => {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
};
export async function authorize(root: string, candidate: string) {
  const real = await fs.realpath(candidate);
  if (!inside(root, real))
    throw new Failure("PATH_NOT_ALLOWED", "符号链接或路径超出登记目录");
  return real;
}
export async function atomicWrite(
  file: string,
  content: string | Uint8Array,
  renameFile: typeof fs.rename = fs.rename,
) {
  const temporary = path.join(
    path.dirname(file),
    `.skill-manager-${randomUUID()}.tmp`,
  );
  try {
    const existing = await fs.stat(file).catch((e) => {
      if (e.code !== "ENOENT") throw e;
      return null;
    });
    const handle = await fs.open(
      temporary,
      "wx",
      existing ? existing.mode & 0o777 : 0o600,
    );
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await renameFile(temporary, file);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          attempt >= 5 ||
          !code ||
          !["EPERM", "EACCES", "EBUSY"].includes(code)
        )
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
      }
    }
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}
export type HookAgentType = "antigravity" | "codex" | "claude" | "gemini";
export type HookSourceRecord = {
  id: string;
  agent: HookAgentType;
  label: string;
  path: string;
  enabled: boolean;
};
export type RuleAgentType =
  | "claude"
  | "codex"
  | "gemini"
  | "cursor"
  | "windsurf"
  | "copilot"
  | "cline"
  | "antigravity"
  | "custom";
export type RuleSourceRecord = {
  id: string;
  agent: RuleAgentType;
  label: string;
  scope: "global" | "project";
  path: string;
  enabled: boolean;
};
export type SkillMetaRecord = {
  favorite?: boolean;
  tags?: string[];
};
export type BackupScope = "skills" | "rules";
export type BackupSummary = {
  id: string;
  createdAt: string;
  sourcePath: string;
  fingerprint: string;
  size: number;
  lineCount: number;
};
export type BackupEntry = BackupSummary & {
  content: string;
};
export type DisabledHookRecord = {
  id: string;
  name: string;
  event: string;
  matcher: string;
  command: string;
  timeout?: number;
  type?: string;
  extraHandlers?: { type: string; command: string; timeout?: number }[];
  disabledAt: string;
};
export type State = {
  schemaVersion: 1;
  directories: { path: string; enabled: boolean }[];
  skills: Record<string, SkillMetaRecord | unknown>;
  defaultDirectories?: Record<string, string>;
  syncFingerprints?: Record<string, Record<string, string>>;
  hookSources?: HookSourceRecord[];
  disabledHooks?: Record<string, DisabledHookRecord[]>;
  ruleSources?: RuleSourceRecord[];
};
export type Operation = {
  id: string;
  operation:
    | "create"
    | "read"
    | "update"
    | "restore"
    | "meta_update"
    | "delete"
    | "copy"
    | "sync"
    | "import"
    | "hook_source_add"
    | "hook_source_remove"
    | "hook_create"
    | "hook_update"
    | "hook_toggle"
    | "hook_delete"
    | "rule_source_add"
    | "rule_source_remove"
    | "rule_update"
    | "rule_restore";
  skillId?: string;
  directoryId?: string;
  path?: string;
  status: "success" | "failed" | "rolled_back" | "skipped" | "cancelled";
  errorCode?: string;
  message?: string;
  createdAt: string;
};
export class Repository {
  private operationQueue: Promise<unknown> = Promise.resolve();
  constructor(public directory: string) {}
  async prepare() {
    await fs.mkdir(this.directory, { recursive: true });
    if ((await fs.realpath(this.directory)) !== this.directory)
      throw new Failure("PATH_NOT_ALLOWED", "元数据目录不允许使用符号链接");
    const file = path.join(this.directory, "state.json");
    const stat = await fs.lstat(file).catch((e) => {
      if (e.code !== "ENOENT") throw e;
      return null;
    });
    if (stat?.isSymbolicLink())
      throw new Failure("PATH_NOT_ALLOWED", "状态文件不允许使用符号链接");
    return file;
  }
  async read(): Promise<State> {
    const file = await this.prepare();
    let raw: string;
    try {
      raw = await fs.readFile(file, "utf8");
    } catch (e: any) {
      if (e.code !== "ENOENT") throw e;
      const empty: State = { schemaVersion: 1, directories: [], skills: {} };
      await atomicWrite(file, JSON.stringify(empty, null, 2));
      return empty;
    }
    try {
      const value = JSON.parse(raw);
      if (
        value.schemaVersion !== 1 ||
        !Array.isArray(value.directories) ||
        !value.skills ||
        Array.isArray(value.skills) ||
        typeof value.skills !== "object" ||
        (value.defaultDirectories !== undefined &&
          (typeof value.defaultDirectories !== "object" ||
            Array.isArray(value.defaultDirectories))) ||
        (value.syncFingerprints !== undefined &&
          (typeof value.syncFingerprints !== "object" ||
            Array.isArray(value.syncFingerprints))) ||
        (value.hookSources !== undefined &&
          !Array.isArray(value.hookSources)) ||
        (value.disabledHooks !== undefined &&
          (typeof value.disabledHooks !== "object" ||
            Array.isArray(value.disabledHooks))) ||
        (value.ruleSources !== undefined &&
          !Array.isArray(value.ruleSources)) ||
        value.directories.some(
          (d: any) =>
            typeof d.path !== "string" ||
            !path.isAbsolute(d.path) ||
            typeof d.enabled !== "boolean",
        )
      )
        throw Error();
      return {
        ...value,
        defaultDirectories: value.defaultDirectories || {},
        syncFingerprints: value.syncFingerprints || {},
        hookSources: value.hookSources || [],
        disabledHooks: value.disabledHooks || {},
        ruleSources: value.ruleSources || [],
      };
    } catch {
      throw new Failure(
        "METADATA_CORRUPTED",
        `元数据损坏，请检查 ${file}`,
        503,
      );
    }
  }
  async write(state: State) {
    await this.read();
    await atomicWrite(await this.prepare(), JSON.stringify(state, null, 2));
  }
  async operations(): Promise<Operation[]> {
    await this.prepare();
    const file = path.join(this.directory, "operations.json");
    let raw: string;
    try {
      raw = await fs.readFile(file, "utf8");
    } catch (e: any) {
      if (e.code !== "ENOENT") throw e;
      await atomicWrite(file, "[]\n");
      return [];
    }
    try {
      const value = JSON.parse(raw);
      if (!Array.isArray(value)) throw Error();
      return value;
    } catch {
      throw new Failure(
        "METADATA_CORRUPTED",
        `操作记录损坏，请检查 ${file}`,
        503,
      );
    }
  }
  async appendOperation(operation: Omit<Operation, "id" | "createdAt">) {
    const result = this.operationQueue.then(async () => {
      const operations = await this.operations();
      operations.push({
        ...operation,
        id: randomUUID(),
        createdAt: new Date().toISOString(),
      });
      await atomicWrite(
        path.join(this.directory, "operations.json"),
        JSON.stringify(operations, null, 2),
      );
    });
    this.operationQueue = result.catch(() => {});
    return result;
  }
  private async backupBucketDir(scope: BackupScope, bucketKey: string) {
    await this.prepare();
    const bucket = hash(bucketKey).slice(0, 24);
    const dir = path.join(this.directory, "backups", scope, bucket);
    await fs.mkdir(dir, { recursive: true });
    await authorize(this.directory, dir);
    return dir;
  }
  async createBackup(
    scope: BackupScope,
    bucketKey: string,
    content: string,
    sourcePath: string,
    limit = 10,
  ): Promise<BackupSummary> {
    const dir = await this.backupBucketDir(scope, bucketKey);
    const now = new Date();
    const id = `${now.toISOString().replace(/[:.]/g, "-")}_${randomUUID().slice(0, 8)}`;
    const entry: BackupEntry = {
      id,
      createdAt: now.toISOString(),
      sourcePath,
      fingerprint: hash(content),
      size: Buffer.byteLength(content, "utf8"),
      lineCount: content ? content.split(/\r?\n/).length : 0,
      content,
    };
    const file = path.join(dir, `${id}.json`);
    await atomicWrite(file, JSON.stringify(entry));
    const names = (await fs.readdir(dir))
      .filter((name) => name.endsWith(".json"))
      .sort();
    if (names.length > limit) {
      const obsolete = names.slice(0, names.length - limit);
      await Promise.all(
        obsolete.map((name) => fs.unlink(path.join(dir, name)).catch(() => {})),
      );
    }
    const { content: _content, ...summary } = entry;
    return summary;
  }
  async listBackups(
    scope: BackupScope,
    bucketKey: string,
  ): Promise<BackupSummary[]> {
    await this.prepare();
    const bucket = hash(bucketKey).slice(0, 24);
    const dir = path.join(this.directory, "backups", scope, bucket);
    const stat = await fs.lstat(dir).catch((e: any) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (!stat || !stat.isDirectory()) return [];
    await authorize(this.directory, dir);
    const names = (await fs.readdir(dir))
      .filter((name) => name.endsWith(".json"))
      .sort()
      .reverse();
    const items: BackupSummary[] = [];
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        await authorize(dir, file);
        const parsed = JSON.parse(await fs.readFile(file, "utf8"));
        if (parsed && typeof parsed.id === "string") {
          items.push({
            id: parsed.id,
            createdAt: parsed.createdAt,
            sourcePath: parsed.sourcePath,
            fingerprint: parsed.fingerprint,
            size: parsed.size,
            lineCount: parsed.lineCount ?? 0,
          });
        }
      } catch {
        // 忽略损坏的单个备份文件，不影响其他备份展示
      }
    }
    return items;
  }
  async readBackup(
    scope: BackupScope,
    bucketKey: string,
    backupId: string,
  ): Promise<BackupEntry> {
    if (!/^[A-Za-z0-9_.-]+$/.test(backupId)) {
      throw new Failure("VALIDATION_ERROR", "无效的备份 ID");
    }
    await this.prepare();
    const bucket = hash(bucketKey).slice(0, 24);
    const dir = path.join(this.directory, "backups", scope, bucket);
    const file = path.join(dir, `${backupId}.json`);
    const stat = await fs.lstat(file).catch((e: any) => {
      if (e.code === "ENOENT")
        throw new Failure("BACKUP_NOT_FOUND", "未找到对应的备份记录", 404);
      throw e;
    });
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Failure("PATH_NOT_ALLOWED", "备份文件非法");
    }
    await authorize(this.directory, file);
    const parsed = JSON.parse(await fs.readFile(file, "utf8"));
    if (!parsed || typeof parsed.content !== "string") {
      throw new Failure("BACKUP_CORRUPTED", "备份文件内容损坏", 500);
    }
    return parsed as BackupEntry;
  }
}

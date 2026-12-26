import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  getHookAdapter,
  HOOK_ADAPTERS,
  listHookAgents,
  type HookRuleInput,
  type ParsedHookEntry,
} from "./hooks-adapters.js";
import {
  atomicWrite,
  Failure,
  hash,
  Repository,
  type DisabledHookRecord,
  type HookAgentType,
  type HookSourceRecord,
} from "./storage.js";

export const EMPTY_HOOK_FINGERPRINT = hash("__EMPTY_HOOK_FILE__");

export type HookRuleView = {
  hookId: string;
  localId: string;
  sourceId: string;
  agent: HookAgentType;
  agentDisplayName: string;
  sourceLabel: string;
  sourcePath: string;
  sourceFingerprint: string;
  name: string;
  enabled: boolean;
  event: string;
  matcher: string;
  command: string;
  timeout?: number;
  handlerType: string;
  extraHandlerCount: number;
  nativeDisableSupported: boolean;
  stashedDisabled: boolean;
};

export type HookSourceView = HookSourceRecord & {
  agentDisplayName: string;
  exists: boolean;
  available: boolean;
  fingerprint: string;
  hookCount: number;
  disabledCount: number;
  error?: string;
  notes?: string;
};

function expandHome(rawPath: string) {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function makeSourceId(normalizedPath: string) {
  return hash(normalizedPath).slice(0, 16);
}

function isDisabledLocalId(localId: string) {
  return localId.startsWith("disabled:");
}

function makeDisabledLocalId(id: string) {
  return `disabled:${id}`;
}

function extractDisabledId(localId: string) {
  return localId.slice("disabled:".length);
}

export class HooksService {
  constructor(public repository: Repository) {}

  agents() {
    return listHookAgents();
  }

  async presets() {
    const state = await this.repository.read();
    const registeredPaths = new Set(
      (state.hookSources || []).map((s) => path.resolve(s.path)),
    );
    const items = Object.values(HOOK_ADAPTERS).flatMap((adapter) =>
      adapter.presets(),
    );
    return Promise.all(
      items.map(async (preset) => {
        const resolved = path.resolve(preset.path);
        const stat = await fs.lstat(resolved).catch((e: any) => {
          if (e.code === "ENOENT") return null;
          return null;
        });
        return {
          ...preset,
          path: resolved,
          exists: Boolean(stat && stat.isFile()),
          registered: registeredPaths.has(resolved),
        };
      }),
    );
  }

  private async readSourceFile(source: HookSourceRecord): Promise<{
    exists: boolean;
    doc: Record<string, any>;
    fingerprint: string;
  }> {
    const adapter = getHookAdapter(source.agent);
    const stat = await fs.lstat(source.path).catch((e: any) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (!stat) {
      return {
        exists: false,
        doc: adapter.emptyDocument(),
        fingerprint: EMPTY_HOOK_FINGERPRINT,
      };
    }
    if (stat.isSymbolicLink()) {
      throw new Failure("PATH_NOT_ALLOWED", "Hook 配置文件不允许使用符号链接");
    }
    if (!stat.isFile()) {
      throw new Failure("VALIDATION_ERROR", "Hook 配置路径不是普通文件");
    }
    const raw = await fs.readFile(source.path, "utf8");
    const fingerprint = hash(raw);
    if (!raw.trim()) {
      return {
        exists: true,
        doc: adapter.emptyDocument(),
        fingerprint,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e: any) {
      throw new Failure(
        "INVALID_HOOK_CONFIG",
        `JSON 解析失败：${e.message || "语法错误"}`,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Failure(
        "INVALID_HOOK_CONFIG",
        "Hook 配置文件顶层必须是 JSON 对象",
      );
    }
    return {
      exists: true,
      doc: parsed as Record<string, any>,
      fingerprint,
    };
  }

  private async writeSourceFile(
    source: HookSourceRecord,
    doc: Record<string, any>,
  ) {
    const dir = path.dirname(source.path);
    await fs.mkdir(dir, { recursive: true });
    const existing = await fs.lstat(source.path).catch((e: any) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (existing?.isSymbolicLink()) {
      throw new Failure("PATH_NOT_ALLOWED", "Hook 配置文件不允许使用符号链接");
    }
    const content = `${JSON.stringify(doc, null, 2)}\n`;
    await atomicWrite(source.path, content);
    return hash(content);
  }

  async registerSource(input: {
    agent: HookAgentType;
    path: string;
    label?: string;
  }): Promise<HookSourceView> {
    const adapter = getHookAdapter(input.agent);
    const expanded = expandHome(input.path);
    if (!path.isAbsolute(expanded)) {
      throw new Failure(
        "VALIDATION_ERROR",
        "请输入绝对路径（支持 ~ 开头），例如 ~/.gemini/config/hooks.json",
      );
    }
    const normalized = path.resolve(expanded);
    if (!normalized.toLowerCase().endsWith(".json")) {
      throw new Failure(
        "VALIDATION_ERROR",
        "Hook 配置文件路径必须以 .json 结尾",
      );
    }
    const stat = await fs.lstat(normalized).catch((e: any) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (stat?.isSymbolicLink()) {
      throw new Failure("PATH_NOT_ALLOWED", "Hook 配置文件不允许使用符号链接");
    }
    if (stat && !stat.isFile()) {
      throw new Failure("VALIDATION_ERROR", "所填路径是目录而非配置文件");
    }

    const state = await this.repository.read();
    const sources = state.hookSources || [];
    if (sources.some((s) => path.resolve(s.path) === normalized)) {
      throw new Failure("ALREADY_EXISTS", "该 Hook 配置文件已登记", 409);
    }

    const defaultLabel =
      input.label?.trim() ||
      `${adapter.displayName} · ${path.basename(path.dirname(normalized))}/${path.basename(normalized)}`;
    const record: HookSourceRecord = {
      id: makeSourceId(normalized),
      agent: input.agent,
      label: defaultLabel,
      path: normalized,
      enabled: true,
    };

    state.hookSources = [...sources, record];
    await this.repository.write(state);
    await this.repository.appendOperation({
      operation: "hook_source_add",
      path: normalized,
      status: "success",
      message: `登记 ${adapter.displayName} Hook 配置源：${defaultLabel}`,
    });
    return this.inspectSource(record, state.disabledHooks?.[record.id] || []);
  }

  async removeSource(sourceId: string) {
    const state = await this.repository.read();
    const sources = state.hookSources || [];
    const target = sources.find((s) => s.id === sourceId);
    if (!target) {
      throw new Failure("NOT_FOUND", "未找到对应的 Hook 配置源", 404);
    }
    state.hookSources = sources.filter((s) => s.id !== sourceId);
    if (state.disabledHooks?.[sourceId]) {
      delete state.disabledHooks[sourceId];
    }
    await this.repository.write(state);
    await this.repository.appendOperation({
      operation: "hook_source_remove",
      path: target.path,
      status: "success",
      message: `移除 Hook 配置源登记（保留磁盘文件）：${target.label}`,
    });
    return { removed: true, sourceId };
  }

  private async inspectSource(
    source: HookSourceRecord,
    disabledList: DisabledHookRecord[],
  ): Promise<HookSourceView> {
    const adapter = getHookAdapter(source.agent);
    try {
      const { exists, doc, fingerprint } = await this.readSourceFile(source);
      const parsed = adapter.parse(doc);
      return {
        ...source,
        agentDisplayName: adapter.displayName,
        exists,
        available: true,
        fingerprint,
        hookCount: parsed.length + disabledList.length,
        disabledCount:
          parsed.filter((item) => !item.enabled).length + disabledList.length,
        notes: adapter.notes,
      };
    } catch (e: any) {
      return {
        ...source,
        agentDisplayName: adapter.displayName,
        exists: true,
        available: false,
        fingerprint: "",
        hookCount: disabledList.length,
        disabledCount: disabledList.length,
        error: e.message || "无法读取配置源",
        notes: adapter.notes,
      };
    }
  }

  async sources(): Promise<HookSourceView[]> {
    const state = await this.repository.read();
    const list = state.hookSources || [];
    return Promise.all(
      list.map((source) =>
        this.inspectSource(source, state.disabledHooks?.[source.id] || []),
      ),
    );
  }

  private toHookView(
    source: HookSourceRecord,
    fingerprint: string,
    entry: ParsedHookEntry,
    stashedDisabled = false,
  ): HookRuleView {
    const adapter = getHookAdapter(source.agent);
    return {
      hookId: `${source.id}::${entry.localId}`,
      localId: entry.localId,
      sourceId: source.id,
      agent: source.agent,
      agentDisplayName: adapter.displayName,
      sourceLabel: source.label,
      sourcePath: source.path,
      sourceFingerprint: fingerprint,
      name: entry.name,
      enabled: entry.enabled,
      event: entry.event,
      matcher: entry.matcher,
      command: entry.command,
      timeout: entry.timeout,
      handlerType: entry.handlerType,
      extraHandlerCount: entry.extraHandlers.length,
      nativeDisableSupported: adapter.nativeDisableSupported,
      stashedDisabled,
    };
  }

  async listHooks(filters?: {
    agent?: HookAgentType;
    sourceId?: string;
    event?: string;
    query?: string;
  }) {
    const state = await this.repository.read();
    const sources = state.hookSources || [];
    const hooks: HookRuleView[] = [];
    const errors: { sourceId: string; path: string; message: string }[] = [];

    for (const source of sources) {
      if (filters?.agent && source.agent !== filters.agent) continue;
      if (filters?.sourceId && source.id !== filters.sourceId) continue;

      const adapter = getHookAdapter(source.agent);
      let fingerprint = EMPTY_HOOK_FINGERPRINT;
      try {
        const loaded = await this.readSourceFile(source);
        fingerprint = loaded.fingerprint;
        const parsed = adapter.parse(loaded.doc);
        for (const entry of parsed) {
          hooks.push(this.toHookView(source, fingerprint, entry, false));
        }
      } catch (e: any) {
        errors.push({
          sourceId: source.id,
          path: source.path,
          message: e.message || "读取 Hook 配置失败",
        });
      }

      const stashed = state.disabledHooks?.[source.id] || [];
      for (const item of stashed) {
        hooks.push(
          this.toHookView(
            source,
            fingerprint,
            {
              localId: makeDisabledLocalId(item.id),
              name: item.name,
              enabled: false,
              event: item.event,
              matcher: item.matcher,
              command: item.command,
              timeout: item.timeout,
              handlerType: item.type || "command",
              extraHandlers: item.extraHandlers || [],
            },
            true,
          ),
        );
      }
    }

    const q = (filters?.query || "").trim().toLocaleLowerCase();
    const filtered = hooks.filter((h) => {
      if (filters?.event && h.event !== filters.event) return false;
      if (!q) return true;
      return `${h.name} ${h.event} ${h.matcher} ${h.command} ${h.sourceLabel} ${h.agentDisplayName}`
        .toLocaleLowerCase()
        .includes(q);
    });

    return {
      hooks: filtered,
      errors,
    };
  }

  private async requireSource(sourceId: string) {
    const state = await this.repository.read();
    const source = (state.hookSources || []).find((s) => s.id === sourceId);
    if (!source) {
      throw new Failure("NOT_FOUND", "未找到对应的 Hook 配置源", 404);
    }
    return { state, source };
  }

  private checkFingerprint(actual: string, expected?: string) {
    if (expected && expected !== actual) {
      throw new Failure(
        "FILE_CONFLICT",
        "Hook 配置文件在外部被修改，请刷新后重试",
        409,
      );
    }
  }

  async createHook(
    sourceId: string,
    input: HookRuleInput & { expectedFingerprint?: string },
  ) {
    const { state, source } = await this.requireSource(sourceId);
    const adapter = getHookAdapter(source.agent);
    const loaded = await this.readSourceFile(source);
    this.checkFingerprint(loaded.fingerprint, input.expectedFingerprint);

    // Codex 原生无 enabled 字段：如果直接创建禁用状态的 Hook，直接存暂存区
    if (!adapter.nativeDisableSupported && input.enabled === false) {
      const event = input.event.trim();
      const command = input.command.trim();
      if (!event || !command) {
        throw new Failure("VALIDATION_ERROR", "触发事件和命令不能为空");
      }
      const matcher = (input.matcher || "").trim();
      const id = randomUUID();
      const record: DisabledHookRecord = {
        id,
        name:
          input.name?.trim() ||
          (matcher ? `${event} (${matcher.replace(/^\^|\$$/g, "")})` : event),
        event,
        matcher,
        command,
        timeout: input.timeout,
        type: "command",
        disabledAt: new Date().toISOString(),
      };
      state.disabledHooks = state.disabledHooks || {};
      state.disabledHooks[sourceId] = [
        ...(state.disabledHooks[sourceId] || []),
        record,
      ];
      await this.repository.write(state);
      await this.repository.appendOperation({
        operation: "hook_create",
        path: source.path,
        status: "success",
        message: `新建已禁用 ${adapter.displayName} Hook：${record.name}`,
      });
      return {
        localId: makeDisabledLocalId(id),
        fingerprint: loaded.fingerprint,
      };
    }

    const { doc, localId } = adapter.createEntry(loaded.doc, input);
    const nextFingerprint = await this.writeSourceFile(source, doc);
    await this.repository.appendOperation({
      operation: "hook_create",
      path: source.path,
      status: "success",
      message: `新建 ${adapter.displayName} Hook：${input.name || input.event}`,
    });
    return { localId, fingerprint: nextFingerprint };
  }

  async updateHook(
    sourceId: string,
    localId: string,
    input: HookRuleInput & { expectedFingerprint?: string },
  ) {
    const { state, source } = await this.requireSource(sourceId);
    const adapter = getHookAdapter(source.agent);
    const loaded = await this.readSourceFile(source);
    this.checkFingerprint(loaded.fingerprint, input.expectedFingerprint);

    if (isDisabledLocalId(localId)) {
      const targetId = extractDisabledId(localId);
      const list = state.disabledHooks?.[sourceId] || [];
      const idx = list.findIndex((item) => item.id === targetId);
      if (idx === -1) {
        throw new Failure("NOT_FOUND", "未找到对应的已禁用 Hook", 404);
      }
      const current = list[idx];
      const event = input.event.trim();
      const command = input.command.trim();
      if (!event || !command) {
        throw new Failure("VALIDATION_ERROR", "触发事件和命令不能为空");
      }
      const matcher = (input.matcher || "").trim();
      const updatedRecord: DisabledHookRecord = {
        ...current,
        name: input.name?.trim() || current.name,
        event,
        matcher,
        command,
        timeout: input.timeout,
      };

      // 如果用户在编辑时切回启用，恢复写回 hooks.json
      if (input.enabled === true) {
        const { doc, localId: restoredLocalId } = adapter.createEntry(
          loaded.doc,
          {
            name: updatedRecord.name,
            event: updatedRecord.event,
            matcher: updatedRecord.matcher,
            command: updatedRecord.command,
            timeout: updatedRecord.timeout,
            enabled: true,
          },
        );
        const nextFingerprint = await this.writeSourceFile(source, doc);
        state.disabledHooks = state.disabledHooks || {};
        state.disabledHooks[sourceId] = list.filter(
          (item) => item.id !== targetId,
        );
        await this.repository.write(state);
        await this.repository.appendOperation({
          operation: "hook_update",
          path: source.path,
          status: "success",
          message: `更新并启用 ${adapter.displayName} Hook：${updatedRecord.name}`,
        });
        return { localId: restoredLocalId, fingerprint: nextFingerprint };
      }

      state.disabledHooks = state.disabledHooks || {};
      state.disabledHooks[sourceId] = list.map((item, i) =>
        i === idx ? updatedRecord : item,
      );
      await this.repository.write(state);
      await this.repository.appendOperation({
        operation: "hook_update",
        path: source.path,
        status: "success",
        message: `更新已禁用 ${adapter.displayName} Hook：${updatedRecord.name}`,
      });
      return { localId, fingerprint: loaded.fingerprint };
    }

    const { doc, localId: nextLocalId } = adapter.updateEntry(
      loaded.doc,
      localId,
      input,
    );

    // 如果是不支持原生禁用的 Agent（Codex），且用户编辑时设为禁用，则移入暂存区
    if (!adapter.nativeDisableSupported && input.enabled === false) {
      const toggled = adapter.toggleEntry(doc, nextLocalId, false);
      const nextFingerprint = await this.writeSourceFile(source, toggled.doc);
      const removed = toggled.removedEntry!;
      const id = randomUUID();
      const record: DisabledHookRecord = {
        id,
        name: input.name?.trim() || removed.name,
        event: removed.event,
        matcher: removed.matcher,
        command: removed.command,
        timeout: removed.timeout,
        type: removed.handlerType,
        extraHandlers: removed.extraHandlers,
        disabledAt: new Date().toISOString(),
      };
      state.disabledHooks = state.disabledHooks || {};
      state.disabledHooks[sourceId] = [
        ...(state.disabledHooks[sourceId] || []),
        record,
      ];
      await this.repository.write(state);
      await this.repository.appendOperation({
        operation: "hook_update",
        path: source.path,
        status: "success",
        message: `更新并禁用 ${adapter.displayName} Hook：${record.name}`,
      });
      return {
        localId: makeDisabledLocalId(id),
        fingerprint: nextFingerprint,
      };
    }

    const nextFingerprint = await this.writeSourceFile(source, doc);
    await this.repository.appendOperation({
      operation: "hook_update",
      path: source.path,
      status: "success",
      message: `更新 ${adapter.displayName} Hook：${input.name || input.event}`,
    });
    return { localId: nextLocalId, fingerprint: nextFingerprint };
  }

  async toggleHook(
    sourceId: string,
    localId: string,
    enabled: boolean,
    expectedFingerprint?: string,
  ) {
    const { state, source } = await this.requireSource(sourceId);
    const adapter = getHookAdapter(source.agent);
    const loaded = await this.readSourceFile(source);
    this.checkFingerprint(loaded.fingerprint, expectedFingerprint);

    if (adapter.nativeDisableSupported) {
      const { doc } = adapter.toggleEntry(loaded.doc, localId, enabled);
      const nextFingerprint = await this.writeSourceFile(source, doc);
      await this.repository.appendOperation({
        operation: "hook_toggle",
        path: source.path,
        status: "success",
        message: `${enabled ? "启用" : "禁用"} ${adapter.displayName} Hook`,
      });
      return { localId, enabled, fingerprint: nextFingerprint };
    }

    // 非原生禁用（Codex）
    if (enabled) {
      if (!isDisabledLocalId(localId)) {
        return { localId, enabled: true, fingerprint: loaded.fingerprint };
      }
      const targetId = extractDisabledId(localId);
      const list = state.disabledHooks?.[sourceId] || [];
      const record = list.find((item) => item.id === targetId);
      if (!record) {
        throw new Failure("NOT_FOUND", "未找到对应的已禁用 Hook", 404);
      }
      const { doc, localId: restoredLocalId } = adapter.createEntry(
        loaded.doc,
        {
          name: record.name,
          event: record.event,
          matcher: record.matcher,
          command: record.command,
          timeout: record.timeout,
          enabled: true,
        },
      );
      // 恢复可能存在的额外 handlers
      if (record.extraHandlers?.length && doc.hooks?.[record.event]) {
        const arr = doc.hooks[record.event];
        const last = arr[arr.length - 1];
        if (last && Array.isArray(last.hooks)) {
          for (const extra of record.extraHandlers) {
            last.hooks.push({
              type: extra.type || "command",
              command: extra.command,
              ...(extra.timeout ? { timeout: extra.timeout } : {}),
            });
          }
        }
      }
      const nextFingerprint = await this.writeSourceFile(source, doc);
      state.disabledHooks = state.disabledHooks || {};
      state.disabledHooks[sourceId] = list.filter(
        (item) => item.id !== targetId,
      );
      await this.repository.write(state);
      await this.repository.appendOperation({
        operation: "hook_toggle",
        path: source.path,
        status: "success",
        message: `恢复启用 ${adapter.displayName} Hook：${record.name}`,
      });
      return {
        localId: restoredLocalId,
        enabled: true,
        fingerprint: nextFingerprint,
      };
    } else {
      if (isDisabledLocalId(localId)) {
        return { localId, enabled: false, fingerprint: loaded.fingerprint };
      }
      const { doc, removedEntry } = adapter.toggleEntry(
        loaded.doc,
        localId,
        false,
      );
      const nextFingerprint = await this.writeSourceFile(source, doc);
      const id = randomUUID();
      const record: DisabledHookRecord = {
        id,
        name: removedEntry!.name,
        event: removedEntry!.event,
        matcher: removedEntry!.matcher,
        command: removedEntry!.command,
        timeout: removedEntry!.timeout,
        type: removedEntry!.handlerType,
        extraHandlers: removedEntry!.extraHandlers,
        disabledAt: new Date().toISOString(),
      };
      state.disabledHooks = state.disabledHooks || {};
      state.disabledHooks[sourceId] = [
        ...(state.disabledHooks[sourceId] || []),
        record,
      ];
      await this.repository.write(state);
      await this.repository.appendOperation({
        operation: "hook_toggle",
        path: source.path,
        status: "success",
        message: `禁用并暂存 ${adapter.displayName} Hook：${record.name}`,
      });
      return {
        localId: makeDisabledLocalId(id),
        enabled: false,
        fingerprint: nextFingerprint,
      };
    }
  }

  async deleteHook(
    sourceId: string,
    localId: string,
    expectedFingerprint?: string,
  ) {
    const { state, source } = await this.requireSource(sourceId);
    const adapter = getHookAdapter(source.agent);

    if (isDisabledLocalId(localId)) {
      const targetId = extractDisabledId(localId);
      const list = state.disabledHooks?.[sourceId] || [];
      const target = list.find((item) => item.id === targetId);
      if (!target) {
        throw new Failure("NOT_FOUND", "未找到对应的已禁用 Hook", 404);
      }
      state.disabledHooks = state.disabledHooks || {};
      state.disabledHooks[sourceId] = list.filter(
        (item) => item.id !== targetId,
      );
      await this.repository.write(state);
      await this.repository.appendOperation({
        operation: "hook_delete",
        path: source.path,
        status: "success",
        message: `删除已禁用 ${adapter.displayName} Hook：${target.name}`,
      });
      return { deleted: true };
    }

    const loaded = await this.readSourceFile(source);
    this.checkFingerprint(loaded.fingerprint, expectedFingerprint);
    const { doc, deleted } = adapter.deleteEntry(loaded.doc, localId);
    if (!deleted) {
      throw new Failure("NOT_FOUND", "未找到对应的 Hook 条目", 404);
    }
    const nextFingerprint = await this.writeSourceFile(source, doc);
    await this.repository.appendOperation({
      operation: "hook_delete",
      path: source.path,
      status: "success",
      message: `删除 ${adapter.displayName} Hook`,
    });
    return { deleted: true, fingerprint: nextFingerprint };
  }

  async resolveOpenTarget(sourceId: string): Promise<string> {
    const { source } = await this.requireSource(sourceId);
    const stat = await fs.lstat(source.path).catch((e: any) => {
      if (e.code === "ENOENT") {
        throw new Failure(
          "FILE_NOT_FOUND",
          "配置文件尚未创建，请先新建一条 Hook 后再打开",
          404,
        );
      }
      throw e;
    });
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Failure("PATH_NOT_ALLOWED", "仅允许打开普通 JSON 配置文件");
    }
    return fs.realpath(source.path);
  }
}

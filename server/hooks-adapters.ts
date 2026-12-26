import os from "node:os";
import path from "node:path";
import { Failure, type HookAgentType } from "./storage.js";

export type HookHandlerSpec = {
  type: string;
  command: string;
  timeout?: number;
};

export type ParsedHookEntry = {
  localId: string;
  name: string;
  enabled: boolean;
  event: string;
  matcher: string;
  command: string;
  timeout?: number;
  handlerType: string;
  extraHandlers: HookHandlerSpec[];
  groupKey?: string;
};

export type HookRuleInput = {
  name?: string;
  event: string;
  matcher?: string;
  command: string;
  timeout?: number;
  enabled?: boolean;
};

export type HookPreset = {
  agent: HookAgentType;
  label: string;
  scope: "global" | "project";
  path: string;
  hint: string;
};

export interface HookAgentAdapter {
  readonly agent: HookAgentType;
  readonly displayName: string;
  readonly nativeDisableSupported: boolean;
  readonly defaultEvents: string[];
  readonly defaultMatcherPlaceholder: string;
  readonly notes?: string;
  presets(): HookPreset[];
  emptyDocument(): Record<string, any>;
  parse(doc: unknown): ParsedHookEntry[];
  createEntry(
    doc: Record<string, any>,
    input: HookRuleInput,
  ): { doc: Record<string, any>; localId: string };
  updateEntry(
    doc: Record<string, any>,
    localId: string,
    input: HookRuleInput,
  ): { doc: Record<string, any>; localId: string };
  toggleEntry(
    doc: Record<string, any>,
    localId: string,
    enabled: boolean,
  ): { doc: Record<string, any>; removedEntry?: ParsedHookEntry };
  deleteEntry(
    doc: Record<string, any>,
    localId: string,
  ): { doc: Record<string, any>; deleted: boolean };
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeHandlers(rawHooks: unknown): HookHandlerSpec[] {
  if (!Array.isArray(rawHooks)) return [];
  const result: HookHandlerSpec[] = [];
  for (const item of rawHooks) {
    if (!isPlainObject(item) || typeof item.command !== "string") continue;
    const handler: HookHandlerSpec = {
      type: typeof item.type === "string" && item.type ? item.type : "command",
      command: item.command,
    };
    if (typeof item.timeout === "number" && Number.isFinite(item.timeout)) {
      handler.timeout = item.timeout;
    }
    result.push(handler);
  }
  return result;
}

function buildHandlerObject(
  command: string,
  timeout?: number,
  handlerType = "command",
): Record<string, any> {
  const obj: Record<string, any> = {
    type: handlerType || "command",
    command,
  };
  if (timeout !== undefined && Number.isFinite(timeout) && timeout > 0) {
    obj.timeout = timeout;
  }
  return obj;
}

function encodePart(value: string) {
  return encodeURIComponent(value);
}

function decodePart(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Failure("VALIDATION_ERROR", "无效的 Hook 标识");
  }
}

function cloneDoc<T>(doc: T): T {
  return JSON.parse(JSON.stringify(doc));
}

// ---------------------------------------------------------------- Antigravity

function makeAntigravityId(name: string, event: string, index: number) {
  return `ag:${encodePart(name)}:${encodePart(event)}:${index}`;
}

function parseAntigravityId(localId: string) {
  const parts = localId.split(":");
  if (parts.length !== 4 || parts[0] !== "ag") {
    throw new Failure("VALIDATION_ERROR", "无效的 Antigravity Hook 标识");
  }
  const index = Number(parts[3]);
  if (!Number.isInteger(index) || index < 0) {
    throw new Failure("VALIDATION_ERROR", "无效的 Antigravity Hook 索引");
  }
  return {
    name: decodePart(parts[1]),
    event: decodePart(parts[2]),
    index,
  };
}

export const antigravityAdapter: HookAgentAdapter = {
  agent: "antigravity",
  displayName: "Antigravity",
  nativeDisableSupported: true,
  defaultEvents: [
    "PreToolUse",
    "PostToolUse",
    "PreInvocation",
    "PostInvocation",
    "Stop",
  ],
  defaultMatcherPlaceholder: "例如 run_command|write_file|edit_file",
  notes: "支持顶层 enabled 开关；matcher 为正则，留空匹配所有工具。",
  presets() {
    const home = os.homedir();
    return [
      {
        agent: "antigravity",
        label: "Antigravity 全局",
        scope: "global",
        path: path.join(home, ".gemini", "config", "hooks.json"),
        hint: "对所有工作区生效（~/.gemini/config/hooks.json）",
      },
    ];
  },
  emptyDocument() {
    return {};
  },
  parse(doc: unknown): ParsedHookEntry[] {
    if (!isPlainObject(doc)) {
      throw new Failure(
        "INVALID_HOOK_CONFIG",
        "Antigravity hooks.json 顶层必须是 JSON 对象",
      );
    }
    const entries: ParsedHookEntry[] = [];
    for (const [name, spec] of Object.entries(doc)) {
      if (!isPlainObject(spec)) continue;
      const enabled = spec.enabled !== false;
      for (const [event, list] of Object.entries(spec)) {
        if (event === "enabled" || !Array.isArray(list)) continue;
        list.forEach((matcherEntry, index) => {
          if (!isPlainObject(matcherEntry)) return;
          const handlers = normalizeHandlers(matcherEntry.hooks);
          const primary = handlers[0];
          entries.push({
            localId: makeAntigravityId(name, event, index),
            name,
            enabled,
            event,
            matcher:
              typeof matcherEntry.matcher === "string"
                ? matcherEntry.matcher
                : "",
            command: primary?.command || "",
            timeout: primary?.timeout,
            handlerType: primary?.type || "command",
            extraHandlers: handlers.slice(1),
            groupKey: name,
          });
        });
      }
    }
    return entries;
  },
  createEntry(rawDoc, input) {
    const doc = cloneDoc(isPlainObject(rawDoc) ? rawDoc : {});
    const name = (input.name || "").trim();
    if (!name) {
      throw new Failure("VALIDATION_ERROR", "Antigravity Hook 必须填写名称");
    }
    const event = input.event.trim();
    if (!event) {
      throw new Failure("VALIDATION_ERROR", "请选择或填写触发事件");
    }
    const command = input.command.trim();
    if (!command) {
      throw new Failure("VALIDATION_ERROR", "请填写要执行的命令");
    }
    if (!isPlainObject(doc[name])) {
      doc[name] = {};
    }
    if (input.enabled === false) {
      doc[name].enabled = false;
    } else if (doc[name].enabled === false && input.enabled === true) {
      delete doc[name].enabled;
    }
    if (!Array.isArray(doc[name][event])) {
      doc[name][event] = [];
    }
    const matcherEntry: Record<string, any> = {
      hooks: [buildHandlerObject(command, input.timeout)],
    };
    const matcher = (input.matcher || "").trim();
    if (matcher) {
      matcherEntry.matcher = matcher;
    }
    doc[name][event].push(matcherEntry);
    const index = doc[name][event].length - 1;
    return { doc, localId: makeAntigravityId(name, event, index) };
  },
  updateEntry(rawDoc, localId, input) {
    const doc = cloneDoc(isPlainObject(rawDoc) ? rawDoc : {});
    const {
      name: oldName,
      event: oldEvent,
      index,
    } = parseAntigravityId(localId);
    const oldSpec = doc[oldName];
    if (
      !isPlainObject(oldSpec) ||
      !Array.isArray(oldSpec[oldEvent]) ||
      !isPlainObject(oldSpec[oldEvent][index])
    ) {
      throw new Failure("NOT_FOUND", "未找到对应的 Antigravity Hook 条目", 404);
    }

    const existingEntry = oldSpec[oldEvent][index];
    const existingHandlers = normalizeHandlers(existingEntry.hooks);
    const primaryType = existingHandlers[0]?.type || "command";
    const extraHandlers = existingHandlers.slice(1);

    const nextName = (input.name || oldName).trim();
    const nextEvent = input.event.trim();
    const nextCommand = input.command.trim();
    if (!nextName || !nextEvent || !nextCommand) {
      throw new Failure("VALIDATION_ERROR", "名称、触发事件和命令不能为空");
    }

    const updatedMatcherEntry: Record<string, any> = {
      ...existingEntry,
      hooks: [
        buildHandlerObject(nextCommand, input.timeout, primaryType),
        ...extraHandlers.map((h) =>
          buildHandlerObject(h.command, h.timeout, h.type),
        ),
      ],
    };
    const matcher = (input.matcher || "").trim();
    if (matcher) {
      updatedMatcherEntry.matcher = matcher;
    } else {
      delete updatedMatcherEntry.matcher;
    }

    // 同名同事件原地更新
    if (nextName === oldName && nextEvent === oldEvent) {
      oldSpec[oldEvent][index] = updatedMatcherEntry;
      if (input.enabled === false) {
        oldSpec.enabled = false;
      } else if (input.enabled === true) {
        delete oldSpec.enabled;
      }
      return { doc, localId: makeAntigravityId(nextName, nextEvent, index) };
    }

    // 改名或换事件：从旧位置移除并插入新位置
    oldSpec[oldEvent].splice(index, 1);
    if (oldSpec[oldEvent].length === 0) {
      delete oldSpec[oldEvent];
    }
    const remainingEvents = Object.keys(oldSpec).filter(
      (k) =>
        k !== "enabled" && Array.isArray(oldSpec[k]) && oldSpec[k].length > 0,
    );
    const oldEnabled = oldSpec.enabled;
    if (remainingEvents.length === 0) {
      delete doc[oldName];
    }

    if (!isPlainObject(doc[nextName])) {
      doc[nextName] = {};
      if (oldEnabled === false && input.enabled === undefined) {
        doc[nextName].enabled = false;
      }
    }
    if (input.enabled === false) {
      doc[nextName].enabled = false;
    } else if (input.enabled === true) {
      delete doc[nextName].enabled;
    }
    if (!Array.isArray(doc[nextName][nextEvent])) {
      doc[nextName][nextEvent] = [];
    }
    doc[nextName][nextEvent].push(updatedMatcherEntry);
    const nextIndex = doc[nextName][nextEvent].length - 1;
    return { doc, localId: makeAntigravityId(nextName, nextEvent, nextIndex) };
  },
  toggleEntry(rawDoc, localId, enabled) {
    const doc = cloneDoc(isPlainObject(rawDoc) ? rawDoc : {});
    const { name, event, index } = parseAntigravityId(localId);
    const spec = doc[name];
    if (
      !isPlainObject(spec) ||
      !Array.isArray(spec[event]) ||
      !isPlainObject(spec[event][index])
    ) {
      throw new Failure("NOT_FOUND", "未找到对应的 Antigravity Hook 条目", 404);
    }
    if (enabled) {
      delete spec.enabled;
    } else {
      spec.enabled = false;
    }
    return { doc };
  },
  deleteEntry(rawDoc, localId) {
    const doc = cloneDoc(isPlainObject(rawDoc) ? rawDoc : {});
    const { name, event, index } = parseAntigravityId(localId);
    const spec = doc[name];
    if (
      !isPlainObject(spec) ||
      !Array.isArray(spec[event]) ||
      index >= spec[event].length
    ) {
      return { doc, deleted: false };
    }
    spec[event].splice(index, 1);
    if (spec[event].length === 0) {
      delete spec[event];
    }
    const remainingEvents = Object.keys(spec).filter(
      (k) => k !== "enabled" && Array.isArray(spec[k]) && spec[k].length > 0,
    );
    if (remainingEvents.length === 0) {
      delete doc[name];
    }
    return { doc, deleted: true };
  },
};

// ---------------------------------------------------------------- Event-Map Adapters (Codex / Claude Code / Gemini CLI)

type EventMapAdapterOptions = {
  agent: HookAgentType;
  prefix: string;
  displayName: string;
  configLabel: string;
  defaultEvents: string[];
  defaultMatcherPlaceholder: string;
  notes: string;
  presets: () => HookPreset[];
};

function createEventMapAdapter(
  options: EventMapAdapterOptions,
): HookAgentAdapter {
  const makeId = (event: string, index: number) =>
    `${options.prefix}:${encodePart(event)}:${index}`;

  const parseId = (localId: string) => {
    const parts = localId.split(":");
    if (parts.length !== 3 || parts[0] !== options.prefix) {
      throw new Failure(
        "VALIDATION_ERROR",
        `无效的 ${options.displayName} Hook 标识`,
      );
    }
    const index = Number(parts[2]);
    if (!Number.isInteger(index) || index < 0) {
      throw new Failure(
        "VALIDATION_ERROR",
        `无效的 ${options.displayName} Hook 索引`,
      );
    }
    return {
      event: decodePart(parts[1]),
      index,
    };
  };

  const deriveName = (event: string, matcher: string, index: number) => {
    const cleanMatcher = matcher.replace(/^\^|\$$/g, "").trim();
    return cleanMatcher
      ? `${event} (${cleanMatcher})`
      : `${event} #${index + 1}`;
  };

  return {
    agent: options.agent,
    displayName: options.displayName,
    nativeDisableSupported: false,
    defaultEvents: options.defaultEvents,
    defaultMatcherPlaceholder: options.defaultMatcherPlaceholder,
    notes: options.notes,
    presets: options.presets,
    emptyDocument() {
      return { hooks: {} };
    },
    parse(doc: unknown): ParsedHookEntry[] {
      if (!isPlainObject(doc)) {
        throw new Failure(
          "INVALID_HOOK_CONFIG",
          `${options.configLabel} 顶层必须是 JSON 对象`,
        );
      }
      const hooksRoot = doc.hooks === undefined ? {} : doc.hooks;
      if (!isPlainObject(hooksRoot)) {
        throw new Failure(
          "INVALID_HOOK_CONFIG",
          `${options.configLabel} 的 hooks 字段必须是 JSON 对象`,
        );
      }
      const entries: ParsedHookEntry[] = [];
      for (const [event, list] of Object.entries(hooksRoot)) {
        if (!Array.isArray(list)) continue;
        list.forEach((matcherEntry, index) => {
          if (!isPlainObject(matcherEntry)) return;
          const handlers = normalizeHandlers(matcherEntry.hooks);
          const primary = handlers[0];
          const matcher =
            typeof matcherEntry.matcher === "string"
              ? matcherEntry.matcher
              : "";
          entries.push({
            localId: makeId(event, index),
            name: deriveName(event, matcher, index),
            enabled: true,
            event,
            matcher,
            command: primary?.command || "",
            timeout: primary?.timeout,
            handlerType: primary?.type || "command",
            extraHandlers: handlers.slice(1),
          });
        });
      }
      return entries;
    },
    createEntry(rawDoc, input) {
      const doc = cloneDoc(isPlainObject(rawDoc) ? rawDoc : { hooks: {} });
      if (!isPlainObject(doc.hooks)) {
        doc.hooks = {};
      }
      const event = input.event.trim();
      const command = input.command.trim();
      if (!event || !command) {
        throw new Failure("VALIDATION_ERROR", "触发事件和命令不能为空");
      }
      if (!Array.isArray(doc.hooks[event])) {
        doc.hooks[event] = [];
      }
      const matcherEntry: Record<string, any> = {
        hooks: [buildHandlerObject(command, input.timeout)],
      };
      const matcher = (input.matcher || "").trim();
      if (matcher) {
        matcherEntry.matcher = matcher;
      }
      doc.hooks[event].push(matcherEntry);
      const index = doc.hooks[event].length - 1;
      return { doc, localId: makeId(event, index) };
    },
    updateEntry(rawDoc, localId, input) {
      const doc = cloneDoc(isPlainObject(rawDoc) ? rawDoc : { hooks: {} });
      const { event: oldEvent, index } = parseId(localId);
      if (
        !isPlainObject(doc.hooks) ||
        !Array.isArray(doc.hooks[oldEvent]) ||
        !isPlainObject(doc.hooks[oldEvent][index])
      ) {
        throw new Failure(
          "NOT_FOUND",
          `未找到对应的 ${options.displayName} Hook 条目`,
          404,
        );
      }
      const existingEntry = doc.hooks[oldEvent][index];
      const existingHandlers = normalizeHandlers(existingEntry.hooks);
      const primaryType = existingHandlers[0]?.type || "command";
      const extraHandlers = existingHandlers.slice(1);

      const nextEvent = input.event.trim();
      const nextCommand = input.command.trim();
      if (!nextEvent || !nextCommand) {
        throw new Failure("VALIDATION_ERROR", "触发事件和命令不能为空");
      }

      const updatedMatcherEntry: Record<string, any> = {
        ...existingEntry,
        hooks: [
          buildHandlerObject(nextCommand, input.timeout, primaryType),
          ...extraHandlers.map((h) =>
            buildHandlerObject(h.command, h.timeout, h.type),
          ),
        ],
      };
      const matcher = (input.matcher || "").trim();
      if (matcher) {
        updatedMatcherEntry.matcher = matcher;
      } else {
        delete updatedMatcherEntry.matcher;
      }

      if (nextEvent === oldEvent) {
        doc.hooks[oldEvent][index] = updatedMatcherEntry;
        return { doc, localId: makeId(nextEvent, index) };
      }

      doc.hooks[oldEvent].splice(index, 1);
      if (doc.hooks[oldEvent].length === 0) {
        delete doc.hooks[oldEvent];
      }
      if (!Array.isArray(doc.hooks[nextEvent])) {
        doc.hooks[nextEvent] = [];
      }
      doc.hooks[nextEvent].push(updatedMatcherEntry);
      const nextIndex = doc.hooks[nextEvent].length - 1;
      return { doc, localId: makeId(nextEvent, nextIndex) };
    },
    toggleEntry(rawDoc, localId, enabled) {
      if (enabled) {
        throw new Failure(
          "VALIDATION_ERROR",
          `${options.displayName} 启用已禁用条目应通过服务层暂存恢复处理`,
        );
      }
      const doc = cloneDoc(isPlainObject(rawDoc) ? rawDoc : { hooks: {} });
      const parsed = this.parse(doc).find((entry) => entry.localId === localId);
      if (!parsed) {
        throw new Failure(
          "NOT_FOUND",
          `未找到对应的 ${options.displayName} Hook 条目`,
          404,
        );
      }
      const { doc: nextDoc } = this.deleteEntry(doc, localId);
      return { doc: nextDoc, removedEntry: parsed };
    },
    deleteEntry(rawDoc, localId) {
      const doc = cloneDoc(isPlainObject(rawDoc) ? rawDoc : { hooks: {} });
      const { event, index } = parseId(localId);
      if (
        !isPlainObject(doc.hooks) ||
        !Array.isArray(doc.hooks[event]) ||
        index >= doc.hooks[event].length
      ) {
        return { doc, deleted: false };
      }
      doc.hooks[event].splice(index, 1);
      if (doc.hooks[event].length === 0) {
        delete doc.hooks[event];
      }
      return { doc, deleted: true };
    },
  };
}

export const codexAdapter: HookAgentAdapter = createEventMapAdapter({
  agent: "codex",
  prefix: "cx",
  displayName: "Codex",
  configLabel: "Codex hooks.json",
  defaultEvents: [
    "PreToolUse",
    "PostToolUse",
    "SessionStart",
    "UserPromptSubmit",
    "Stop",
  ],
  defaultMatcherPlaceholder: "例如 ^Bash$",
  notes:
    "项目级 .codex/hooks.json 修改后需在 Codex 中执行 /hooks 确认 Trust；禁用条目会由管理台暂存，重新启用时无损恢复。",
  presets() {
    const home = os.homedir();
    return [
      {
        agent: "codex",
        label: "Codex 全局",
        scope: "global",
        path: path.join(home, ".codex", "hooks.json"),
        hint: "对所有 Codex 会话生效（~/.codex/hooks.json）",
      },
    ];
  },
});

export const claudeAdapter: HookAgentAdapter = createEventMapAdapter({
  agent: "claude",
  prefix: "cc",
  displayName: "Claude Code",
  configLabel: "Claude Code settings.json",
  defaultEvents: [
    "PreToolUse",
    "PostToolUse",
    "Notification",
    "UserPromptSubmit",
    "Stop",
    "SubagentStop",
    "SessionStart",
    "PreCompact",
  ],
  defaultMatcherPlaceholder: "例如 Bash|Edit|Write",
  notes:
    "只读写 settings.json 里的 hooks 字段，完整保留 permissions、model 等其他配置；项目级可登记 .claude/settings.json 或 .claude/settings.local.json。",
  presets() {
    const home = os.homedir();
    return [
      {
        agent: "claude",
        label: "Claude Code 全局",
        scope: "global",
        path: path.join(home, ".claude", "settings.json"),
        hint: "对所有 Claude Code 会话生效（~/.claude/settings.json）",
      },
    ];
  },
});

export const geminiAdapter: HookAgentAdapter = createEventMapAdapter({
  agent: "gemini",
  prefix: "gm",
  displayName: "Gemini CLI",
  configLabel: "Gemini CLI settings.json",
  defaultEvents: [
    "BeforeTool",
    "AfterTool",
    "BeforeAgent",
    "AfterAgent",
    "Notification",
    "SessionStart",
    "SessionEnd",
  ],
  defaultMatcherPlaceholder: "例如 write_file|run_shell_command",
  notes:
    "只读写 settings.json 里的 hooks 字段，保留其他配置不变；项目级可登记 .gemini/settings.json。",
  presets() {
    const home = os.homedir();
    return [
      {
        agent: "gemini",
        label: "Gemini CLI 全局",
        scope: "global",
        path: path.join(home, ".gemini", "settings.json"),
        hint: "对所有 Gemini CLI 会话生效（~/.gemini/settings.json）",
      },
    ];
  },
});

// ---------------------------------------------------------------- Registry

export const HOOK_ADAPTERS: Record<HookAgentType, HookAgentAdapter> = {
  antigravity: antigravityAdapter,
  codex: codexAdapter,
  claude: claudeAdapter,
  gemini: geminiAdapter,
};

export function getHookAdapter(agent: HookAgentType): HookAgentAdapter {
  const adapter = HOOK_ADAPTERS[agent];
  if (!adapter) {
    throw new Failure("VALIDATION_ERROR", `暂不支持的 Agent 类型：${agent}`);
  }
  return adapter;
}

export function listHookAgents() {
  return Object.values(HOOK_ADAPTERS).map((adapter) => ({
    agent: adapter.agent,
    displayName: adapter.displayName,
    nativeDisableSupported: adapter.nativeDisableSupported,
    defaultEvents: adapter.defaultEvents,
    defaultMatcherPlaceholder: adapter.defaultMatcherPlaceholder,
    notes: adapter.notes || "",
  }));
}

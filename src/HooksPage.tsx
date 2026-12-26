import React, { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import styles from "./style.module.css";

type HookAgentType = "antigravity" | "codex" | "claude" | "gemini";

function agentBadgeClass(agent: HookAgentType) {
  if (agent === "antigravity") return styles.agentBadgeAg;
  if (agent === "claude") return styles.agentBadgeClaude;
  if (agent === "gemini") return styles.agentBadgeGemini;
  return styles.agentBadgeCodex;
}

function agentLabel(agent: HookAgentType) {
  if (agent === "antigravity") return "Antigravity";
  if (agent === "claude") return "Claude Code";
  if (agent === "gemini") return "Gemini CLI";
  return "Codex";
}

function agentPathPlaceholder(agent: HookAgentType) {
  if (agent === "antigravity") {
    return "例如 ~/.gemini/config/hooks.json 或 ~/repo/.agents/hooks.json";
  }
  if (agent === "claude") {
    return "例如 ~/.claude/settings.json 或 ~/repo/.claude/settings.json";
  }
  if (agent === "gemini") {
    return "例如 ~/.gemini/settings.json 或 ~/repo/.gemini/settings.json";
  }
  return "例如 ~/.codex/hooks.json 或 ~/repo/.codex/hooks.json";
}

type AgentMeta = {
  agent: HookAgentType;
  displayName: string;
  nativeDisableSupported: boolean;
  defaultEvents: string[];
  defaultMatcherPlaceholder: string;
  notes: string;
};

type HookPreset = {
  agent: HookAgentType;
  label: string;
  scope: "global" | "project";
  path: string;
  hint: string;
  exists: boolean;
  registered: boolean;
};

type HookSource = {
  id: string;
  agent: HookAgentType;
  agentDisplayName: string;
  label: string;
  path: string;
  enabled: boolean;
  exists: boolean;
  available: boolean;
  fingerprint: string;
  hookCount: number;
  disabledCount: number;
  error?: string;
  notes?: string;
};

type HookRule = {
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

async function api(url: string, method = "GET", body?: unknown) {
  const response = await fetch(`/api${url}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const value = await response.json();
  if (!response.ok) {
    throw Object.assign(new Error(value.error?.message || "请求失败"), {
      code: value.error?.code,
    });
  }
  return value.data;
}

type EditorState = {
  mode: "create" | "edit";
  sourceId: string;
  localId?: string;
  expectedFingerprint?: string;
  name: string;
  event: string;
  matcher: string;
  command: string;
  timeout: string;
  enabled: boolean;
};

export default function HooksPage() {
  const [agents, setAgents] = useState<AgentMeta[]>([]);
  const [presets, setPresets] = useState<HookPreset[]>([]);
  const [sources, setSources] = useState<HookSource[]>([]);
  const [hooks, setHooks] = useState<HookRule[]>([]);
  const [errors, setErrors] = useState<
    { sourceId: string; path: string; message: string }[]
  >([]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // 登记表单
  const [newSourceAgent, setNewSourceAgent] =
    useState<HookAgentType>("antigravity");
  const [newSourcePath, setNewSourcePath] = useState("");
  const [newSourceLabel, setNewSourceLabel] = useState("");

  // 筛选
  const [query, setQuery] = useState("");
  const [agentFilter, setAgentFilter] = useState("");
  const [sourceFilter, setSourceFilter] = useState("");
  const [eventFilter, setEventFilter] = useState("");

  // 新建/编辑表单
  const [editor, setEditor] = useState<EditorState | null>(null);

  async function refresh() {
    setBusy(true);
    setError("");
    try {
      const [meta, sourceList, hookData] = await Promise.all([
        api("/hooks/meta"),
        api("/hooks/sources"),
        api("/hooks"),
      ]);
      setAgents(meta.agents || []);
      setPresets(meta.presets || []);
      setSources(sourceList || []);
      setHooks(hookData.hooks || []);
      setErrors(hookData.errors || []);
    } catch (e: any) {
      setError(e.message || "加载 Hook 配置失败");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  const agentMap = useMemo(() => {
    const map = new Map<HookAgentType, AgentMeta>();
    for (const item of agents) map.set(item.agent, item);
    return map;
  }, [agents]);

  const availableSources = useMemo(
    () => sources.filter((s) => s.available),
    [sources],
  );

  const allEvents = useMemo(() => {
    const set = new Set<string>();
    for (const h of hooks) set.add(h.event);
    return Array.from(set).sort();
  }, [hooks]);

  const filteredHooks = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    return hooks.filter((h) => {
      if (agentFilter && h.agent !== agentFilter) return false;
      if (sourceFilter && h.sourceId !== sourceFilter) return false;
      if (eventFilter && h.event !== eventFilter) return false;
      if (!q) return true;
      return `${h.name} ${h.event} ${h.matcher} ${h.command} ${h.sourceLabel} ${h.agentDisplayName}`
        .toLocaleLowerCase()
        .includes(q);
    });
  }, [hooks, query, agentFilter, sourceFilter, eventFilter]);

  async function registerSource(payload: {
    agent: HookAgentType;
    path: string;
    label?: string;
  }) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api("/hooks/sources", "POST", payload);
      setNewSourcePath("");
      setNewSourceLabel("");
      setNotice("已登记 Hook 配置源");
      await refresh();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function openSourceInEditor(source: HookSource) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await api(`/hooks/sources/${source.id}/open`, "POST", {});
      setNotice(`已调用系统默认编辑器打开：${res.path}`);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function removeSource(source: HookSource) {
    if (
      !confirm(
        `移除「${source.label}」的登记？\n磁盘上的 ${source.path} 会原样保留。`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api(`/hooks/sources/${source.id}`, "DELETE");
      setNotice(`已移除配置源登记：${source.label}`);
      await refresh();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  function openCreateModal() {
    const defaultSource =
      availableSources.find((s) => s.id === sourceFilter) ||
      availableSources[0];
    if (!defaultSource) return;
    const meta = agentMap.get(defaultSource.agent);
    setEditor({
      mode: "create",
      sourceId: defaultSource.id,
      expectedFingerprint: defaultSource.fingerprint,
      name: "",
      event: meta?.defaultEvents[0] || "PreToolUse",
      matcher: "",
      command: "",
      timeout: "5",
      enabled: true,
    });
  }

  function openEditModal(rule: HookRule) {
    setEditor({
      mode: "edit",
      sourceId: rule.sourceId,
      localId: rule.localId,
      expectedFingerprint: rule.sourceFingerprint,
      name: rule.name,
      event: rule.event,
      matcher: rule.matcher,
      command: rule.command,
      timeout: rule.timeout !== undefined ? String(rule.timeout) : "",
      enabled: rule.enabled,
    });
  }

  async function submitEditor(e: React.FormEvent) {
    e.preventDefault();
    if (!editor) return;
    const targetSource = sources.find((s) => s.id === editor.sourceId);
    if (!targetSource) {
      setError("请选择有效的配置源");
      return;
    }
    const timeoutVal = editor.timeout.trim()
      ? Number(editor.timeout.trim())
      : undefined;
    if (
      timeoutVal !== undefined &&
      (!Number.isFinite(timeoutVal) || timeoutVal <= 0)
    ) {
      setError("超时时间必须是大于 0 的数字（单位：秒）");
      return;
    }

    setBusy(true);
    setError("");
    setNotice("");
    try {
      const payload: Record<string, any> = {
        sourceId: editor.sourceId,
        event: editor.event.trim(),
        command: editor.command.trim(),
        enabled: editor.enabled,
        expectedFingerprint:
          editor.expectedFingerprint || targetSource.fingerprint || undefined,
      };
      if (editor.name.trim()) payload.name = editor.name.trim();
      if (editor.matcher.trim()) payload.matcher = editor.matcher.trim();
      if (timeoutVal !== undefined) payload.timeout = timeoutVal;

      if (editor.mode === "create") {
        await api("/hooks", "POST", payload);
        setNotice("已新建 Hook 规则");
      } else {
        await api("/hooks/rule", "PUT", {
          ...payload,
          localId: editor.localId,
        });
        setNotice("已更新 Hook 规则");
      }
      setEditor(null);
      await refresh();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function toggleRule(rule: HookRule) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api("/hooks/rule/toggle", "POST", {
        sourceId: rule.sourceId,
        localId: rule.localId,
        enabled: !rule.enabled,
        expectedFingerprint: rule.sourceFingerprint || undefined,
      });
      setNotice(`${!rule.enabled ? "已启用" : "已禁用"} Hook：${rule.name}`);
      await refresh();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteRule(rule: HookRule) {
    if (!confirm(`确定删除 Hook「${rule.name}」吗？将从对应配置文件中移除。`)) {
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api("/hooks/rule/delete", "POST", {
        sourceId: rule.sourceId,
        localId: rule.localId,
        expectedFingerprint: rule.sourceFingerprint || undefined,
      });
      setNotice(`已删除 Hook：${rule.name}`);
      await refresh();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  const editorSource = editor
    ? sources.find((s) => s.id === editor.sourceId)
    : undefined;
  const editorAgentMeta = editorSource
    ? agentMap.get(editorSource.agent)
    : undefined;

  return (
    <>
      <nav className={styles.topNav} aria-label="主导航">
        <Link className={styles.navLink} to="/">
          Skill 创作
        </Link>
        <Link
          className={`${styles.navLink} ${styles.navLinkActive}`}
          to="/hooks"
        >
          Hook 管理
        </Link>
        <Link className={styles.navLink} to="/rules">
          Rules 规则
        </Link>
        <Link className={styles.navLink} to="/operations">
          操作记录
        </Link>
      </nav>

      <div className={styles.heading}>
        <div>
          <p className={styles.eyebrow}>AGENT HOOKS</p>
          <h1>Hook 管理</h1>
          <small>
            统一管理 Antigravity、Codex、Claude Code、Gemini CLI 的生命周期
            Hook（保留非 hooks 配置字段、原子写入、指纹防冲突、操作留痕）
          </small>
        </div>
        <div className={styles.row}>
          <button disabled={busy} onClick={() => void refresh()}>
            刷新
          </button>
          <button
            className={styles.primary}
            disabled={busy || availableSources.length === 0}
            onClick={openCreateModal}
          >
            ＋ 新建 Hook
          </button>
        </div>
      </div>

      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      {notice && <p className={styles.notice}>{notice}</p>}

      <details className={styles.panel} open={sources.length === 0}>
        <summary>Hook 配置源管理 · {sources.length} 个配置源</summary>
        <p>
          登记本机全局或项目级 <code>hooks.json</code>
          （若文件尚未创建也可先登记，新建第一条 Hook 时会自动生成）。
        </p>

        {presets.length > 0 && (
          <div className={styles.presetGrid}>
            {presets.map((preset) => (
              <div className={styles.presetCard} key={preset.path}>
                <div>
                  <strong>{preset.label}</strong>
                  <span className={agentBadgeClass(preset.agent)}>
                    {agentLabel(preset.agent)}
                  </span>
                  <small>{preset.path}</small>
                  <small>
                    {preset.exists ? "本机已检测到该文件" : "文件尚未创建"}
                  </small>
                </div>
                <button
                  disabled={busy || preset.registered}
                  onClick={() =>
                    void registerSource({
                      agent: preset.agent,
                      path: preset.path,
                      label: preset.label,
                    })
                  }
                >
                  {preset.registered ? "已登记" : "一键登记"}
                </button>
              </div>
            ))}
          </div>
        )}

        <form
          className={styles.hookSourceForm}
          onSubmit={(e) => {
            e.preventDefault();
            void registerSource({
              agent: newSourceAgent,
              path: newSourcePath,
              label: newSourceLabel || undefined,
            });
          }}
        >
          <select
            aria-label="Agent 类型"
            value={newSourceAgent}
            onChange={(e) => setNewSourceAgent(e.target.value as HookAgentType)}
          >
            <option value="antigravity">Antigravity</option>
            <option value="codex">Codex</option>
            <option value="claude">Claude Code</option>
            <option value="gemini">Gemini CLI</option>
          </select>
          <input
            aria-label="Hook 配置文件路径"
            placeholder={agentPathPlaceholder(newSourceAgent)}
            value={newSourcePath}
            onChange={(e) => setNewSourcePath(e.target.value)}
            required
          />
          <input
            aria-label="备注名称（可选）"
            placeholder="备注名（可选）"
            value={newSourceLabel}
            onChange={(e) => setNewSourceLabel(e.target.value)}
          />
          <button disabled={busy}>登记配置源</button>
        </form>

        {sources.map((source) => (
          <div className={styles.directory} key={source.id}>
            <div>
              <strong>{source.label}</strong>{" "}
              <span className={agentBadgeClass(source.agent)}>
                {source.agentDisplayName}
              </span>{" "}
              <span className={styles.badge}>
                {source.hookCount} 条规则
                {source.disabledCount > 0
                  ? `（${source.disabledCount} 禁用）`
                  : ""}
              </span>
              {!source.exists && source.available && (
                <span className={styles.skipped}> 尚未创建文件</span>
              )}
              <small>{source.path}</small>
              {!source.available && source.error && (
                <small className={styles.error}>读取失败：{source.error}</small>
              )}
            </div>
            <div className={styles.row}>
              <button
                disabled={busy || !source.exists}
                title={
                  source.exists
                    ? "用系统默认编辑器打开此配置文件"
                    : "文件尚未创建"
                }
                onClick={() => void openSourceInEditor(source)}
              >
                用默认编辑器打开
              </button>
              <button disabled={busy} onClick={() => void removeSource(source)}>
                移除登记
              </button>
            </div>
          </div>
        ))}
      </details>

      {errors.length > 0 && (
        <div className={styles.panel}>
          <h2>配置解析异常</h2>
          {errors.map((err) => (
            <p className={styles.error} key={err.sourceId}>
              <code>{err.path}</code>：{err.message}
            </p>
          ))}
        </div>
      )}

      {sources.some((s) => s.agent !== "antigravity") && (
        <p className={styles.hintBar}>
          提示：对于不支持原生禁用的 Agent（Codex / Claude Code / Gemini
          CLI），管理台禁用 Hook
          时会将其从配置文件移出并本地暂存，重新启用时无损恢复，且完整保留{" "}
          <code>settings.json</code> 中除 <code>hooks</code> 外的其他字段。
        </p>
      )}

      <div className={styles.toolbar}>
        <input
          aria-label="搜索 Hook"
          placeholder="搜索名称、事件、matcher 或命令…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select
          aria-label="按 Agent 筛选"
          value={agentFilter}
          onChange={(e) => setAgentFilter(e.target.value)}
        >
          <option value="">全部 Agent</option>
          {agents.map((a) => (
            <option key={a.agent} value={a.agent}>
              {a.displayName}
            </option>
          ))}
        </select>
        <select
          aria-label="按配置源筛选"
          value={sourceFilter}
          onChange={(e) => setSourceFilter(e.target.value)}
        >
          <option value="">全部配置源</option>
          {sources.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
        <select
          aria-label="按事件筛选"
          value={eventFilter}
          onChange={(e) => setEventFilter(e.target.value)}
        >
          <option value="">全部事件</option>
          {allEvents.map((ev) => (
            <option key={ev} value={ev}>
              {ev}
            </option>
          ))}
        </select>
      </div>

      {filteredHooks.length === 0 ? (
        <div className={`${styles.panel} ${styles.empty}`}>
          {sources.length === 0 ? (
            <p>
              还没有登记任何 Hook 配置源。可以先在上方点击「一键登记」或手动添加{" "}
              <code>hooks.json</code> 路径。
            </p>
          ) : (
            <p>
              当前筛选条件下没有 Hook 规则。点击右上角「＋ 新建 Hook」即可添加。
            </p>
          )}
        </div>
      ) : (
        <div className={styles.hookList}>
          {filteredHooks.map((rule) => (
            <article
              key={rule.hookId}
              className={`${styles.hookCard} ${
                !rule.enabled ? styles.hookCardDisabled : ""
              }`}
            >
              <div className={styles.hookCardHeader}>
                <div className={styles.hookCardTitle}>
                  <span className={agentBadgeClass(rule.agent)}>
                    {rule.agentDisplayName}
                  </span>
                  <strong>{rule.name}</strong>
                  <span className={styles.eventBadge}>{rule.event}</span>
                  <span
                    className={rule.enabled ? styles.success : styles.skipped}
                  >
                    {rule.enabled
                      ? "已启用"
                      : rule.stashedDisabled
                        ? "已禁用（已暂存）"
                        : "已禁用"}
                  </span>
                </div>
                <div className={styles.row}>
                  <button disabled={busy} onClick={() => void toggleRule(rule)}>
                    {rule.enabled ? "禁用" : "启用"}
                  </button>
                  <button disabled={busy} onClick={() => openEditModal(rule)}>
                    编辑
                  </button>
                  <button disabled={busy} onClick={() => void deleteRule(rule)}>
                    删除
                  </button>
                </div>
              </div>

              <div className={styles.hookMetaGrid}>
                <div>
                  <small>Matcher</small>
                  <code>{rule.matcher || "*（匹配全部）"}</code>
                </div>
                <div>
                  <small>执行命令</small>
                  <code>{rule.command}</code>
                </div>
                <div>
                  <small>超时 / 处理器</small>
                  <code>
                    {rule.timeout !== undefined ? `${rule.timeout}s` : "默认"}
                    {rule.extraHandlerCount > 0
                      ? ` · 另有 ${rule.extraHandlerCount} 个 handler（编辑时自动保留）`
                      : ""}
                  </code>
                </div>
              </div>

              <small className={styles.hookSourceFooter}>
                配置源：{rule.sourceLabel} · <code>{rule.sourcePath}</code>
              </small>
            </article>
          ))}
        </div>
      )}

      {editor && (
        <div
          className={styles.modalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label={editor.mode === "create" ? "新建 Hook" : "编辑 Hook"}
        >
          <form className={styles.modalCard} onSubmit={submitEditor}>
            <div className={styles.copyHeader}>
              <h2>{editor.mode === "create" ? "新建 Hook" : "编辑 Hook"}</h2>
              <button
                type="button"
                onClick={() => setEditor(null)}
                disabled={busy}
              >
                关闭
              </button>
            </div>

            <label>
              所属配置源
              <select
                value={editor.sourceId}
                disabled={editor.mode === "edit"}
                onChange={(e) => {
                  const nextSource = sources.find(
                    (s) => s.id === e.target.value,
                  );
                  const meta = nextSource
                    ? agentMap.get(nextSource.agent)
                    : undefined;
                  setEditor({
                    ...editor,
                    sourceId: e.target.value,
                    expectedFingerprint: nextSource?.fingerprint,
                    event: meta?.defaultEvents[0] || editor.event,
                  });
                }}
              >
                {availableSources.map((s) => (
                  <option key={s.id} value={s.id}>
                    [{s.agentDisplayName}] {s.label} ({s.path})
                  </option>
                ))}
              </select>
            </label>

            {editorSource?.agent === "antigravity" ? (
              <label>
                Hook 名称（Antigravity 顶层键名）
                <input
                  placeholder="例如 host-connector-guard"
                  value={editor.name}
                  onChange={(e) =>
                    setEditor({ ...editor, name: e.target.value })
                  }
                  required
                />
              </label>
            ) : (
              <label>
                备注名称（可选，原生配置仅保存事件与命令）
                <input
                  placeholder="例如 bash-safety-guard"
                  value={editor.name}
                  onChange={(e) =>
                    setEditor({ ...editor, name: e.target.value })
                  }
                />
              </label>
            )}

            <label>
              触发事件
              <input
                list="hook-event-options"
                placeholder="例如 PreToolUse"
                value={editor.event}
                onChange={(e) =>
                  setEditor({ ...editor, event: e.target.value })
                }
                required
              />
              <datalist id="hook-event-options">
                {(editorAgentMeta?.defaultEvents || ["PreToolUse"]).map(
                  (ev) => (
                    <option key={ev} value={ev} />
                  ),
                )}
              </datalist>
            </label>

            <label>
              Matcher（工具名正则，留空匹配全部）
              <input
                placeholder={
                  editorAgentMeta?.defaultMatcherPlaceholder ||
                  "例如 run_command|write_file"
                }
                value={editor.matcher}
                onChange={(e) =>
                  setEditor({ ...editor, matcher: e.target.value })
                }
              />
            </label>

            <label>
              执行命令（Command）
              <input
                placeholder="例如 python3 ~/.gemini/config/scripts/host_guard.py"
                value={editor.command}
                onChange={(e) =>
                  setEditor({ ...editor, command: e.target.value })
                }
                required
              />
            </label>

            <div className={styles.row}>
              <label style={{ flex: 1 }}>
                超时时间（秒，可选）
                <input
                  type="number"
                  min="1"
                  max="3600"
                  placeholder="例如 5"
                  value={editor.timeout}
                  onChange={(e) =>
                    setEditor({ ...editor, timeout: e.target.value })
                  }
                />
              </label>
              <label className={styles.inlineCheckbox}>
                <input
                  type="checkbox"
                  checked={editor.enabled}
                  onChange={(e) =>
                    setEditor({ ...editor, enabled: e.target.checked })
                  }
                />
                <span>启用该 Hook</span>
              </label>
            </div>

            {editorAgentMeta?.notes && <small>{editorAgentMeta.notes}</small>}

            <div
              className={styles.row}
              style={{ justifyContent: "flex-end", marginTop: 16 }}
            >
              <button
                type="button"
                disabled={busy}
                onClick={() => setEditor(null)}
              >
                取消
              </button>
              <button className={styles.primary} disabled={busy}>
                {busy
                  ? "保存中…"
                  : editor.mode === "create"
                    ? "保存并写入"
                    : "保存修改"}
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}

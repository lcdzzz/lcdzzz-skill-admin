import React, { Suspense, lazy, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import styles from "./style.module.css";

const Editor = lazy(() => import("./Editor"));

type RuleAgentType =
  | "claude"
  | "codex"
  | "gemini"
  | "cursor"
  | "windsurf"
  | "copilot"
  | "cline"
  | "antigravity"
  | "custom";

type RuleAgentMeta = {
  agent: RuleAgentType;
  displayName: string;
  defaultFileHint: string;
};

type RulePreset = {
  agent: RuleAgentType;
  label: string;
  scope: "global" | "project";
  path: string;
  hint: string;
  exists: boolean;
  registered: boolean;
};

type RuleSource = {
  id: string;
  agent: RuleAgentType;
  agentDisplayName: string;
  label: string;
  scope: "global" | "project";
  path: string;
  enabled: boolean;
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

type BackupSummary = {
  id: string;
  createdAt: string;
  sourcePath: string;
  fingerprint: string;
  size: number;
  lineCount: number;
};

type RuleDetail = RuleSource & {
  content: string;
  backups: BackupSummary[];
};

type ScannedCandidate = {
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

function budgetLabel(level: RuleSource["budgetLevel"]) {
  if (level === "heavy") return "上下文偏重";
  if (level === "watch") return "注意体积";
  return "体积适中";
}

export default function RulesPage() {
  const [agents, setAgents] = useState<RuleAgentMeta[]>([]);
  const [presets, setPresets] = useState<RulePreset[]>([]);
  const [sources, setSources] = useState<RuleSource[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [detail, setDetail] = useState<RuleDetail | null>(null);
  const [content, setContent] = useState("");
  const [conflict, setConflict] = useState(false);

  const [filterAgent, setFilterAgent] = useState("");
  const [filterScope, setFilterScope] = useState("");
  const [query, setQuery] = useState("");

  const [newAgent, setNewAgent] = useState<RuleAgentType>("claude");
  const [newScope, setNewScope] = useState<"global" | "project">("project");
  const [newPath, setNewPath] = useState("");
  const [newLabel, setNewLabel] = useState("");

  const [scanDir, setScanDir] = useState("");
  const [scanResults, setScanResults] = useState<ScannedCandidate[]>([]);
  const [scannedRoot, setScannedRoot] = useState("");

  const [backupsOpen, setBackupsOpen] = useState(false);
  const [previewBackup, setPreviewBackup] = useState<{
    id: string;
    createdAt: string;
    content: string;
  } | null>(null);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function refresh(keepSelectedId = selectedId) {
    setBusy(true);
    setError("");
    try {
      const params = new URLSearchParams();
      if (filterAgent) params.set("agent", filterAgent);
      if (filterScope) params.set("scope", filterScope);
      if (query.trim()) params.set("query", query.trim());
      const qs = params.toString() ? `?${params.toString()}` : "";
      const [meta, list] = await Promise.all([
        api("/rules/meta"),
        api(`/rules${qs}`),
      ]);
      setAgents(meta.agents || []);
      setPresets(meta.presets || []);
      setSources(list || []);
      const nextId =
        keepSelectedId &&
        list.some((item: RuleSource) => item.id === keepSelectedId)
          ? keepSelectedId
          : list[0]?.id || "";
      setSelectedId(nextId);
      if (nextId) {
        await loadDetail(nextId);
      } else {
        setDetail(null);
        setContent("");
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function loadDetail(id: string) {
    try {
      const value: RuleDetail = await api(`/rules/${id}`);
      setDetail(value);
      setContent(value.content);
      setConflict(false);
      setPreviewBackup(null);
    } catch (e: any) {
      setError(e.message);
      setDetail(null);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function registerRule(input: {
    agent: RuleAgentType;
    path: string;
    label?: string;
    scope?: "global" | "project";
  }) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const created: RuleSource = await api("/rules", "POST", input);
      setNotice(`已登记规则文件：${created.label}`);
      if (scannedRoot) {
        setScanResults((prev) =>
          prev.map((item) =>
            item.path === created.path ? { ...item, registered: true } : item,
          ),
        );
      }
      await refresh(created.id);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function removeRule(source: RuleSource) {
    if (
      !confirm(`确定移除「${source.label}」的登记吗？磁盘原文件不会被删除。`)
    ) {
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api(`/rules/${source.id}`, "DELETE");
      setNotice(`已移除登记：${source.label}`);
      await refresh(selectedId === source.id ? "" : selectedId);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleScanProject(e: React.FormEvent) {
    e.preventDefault();
    if (!scanDir.trim()) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await api("/rules/scan-project", "POST", {
        projectPath: scanDir.trim(),
      });
      setScannedRoot(res.projectPath);
      setScanResults(res.candidates || []);
      setNotice(
        res.candidates?.length
          ? `在项目中发现 ${res.candidates.length} 个规则文件`
          : "未在该项目目录下发现常见规则文件，可直接下方手动登记",
      );
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function save(force = false) {
    if (!detail) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const updated: RuleDetail = await api(`/rules/${detail.id}`, "PUT", {
        content,
        expectedFingerprint: detail.fingerprint,
        force,
      });
      setDetail(updated);
      setContent(updated.content);
      setConflict(false);
      setNotice("规则文件已安全保存（旧版本已自动备份）");
      setSources((prev) =>
        prev.map((item) =>
          item.id === updated.id
            ? {
                ...item,
                exists: updated.exists,
                size: updated.size,
                lineCount: updated.lineCount,
                charCount: updated.charCount,
                estimatedTokens: updated.estimatedTokens,
                budgetLevel: updated.budgetLevel,
                modifiedAt: updated.modifiedAt,
                fingerprint: updated.fingerprint,
              }
            : item,
        ),
      );
    } catch (e: any) {
      setError(e.message);
      setConflict(e.code === "CONFLICT");
    } finally {
      setBusy(false);
    }
  }

  async function openRuleInEditor() {
    if (!detail) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await api(`/rules/${detail.id}/open`, "POST", {});
      setNotice(`已调用系统默认编辑器打开：${res.path}`);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function restoreBackup(backupId: string, force = false) {
    if (!detail) return;
    if (
      !force &&
      !confirm("确定恢复到这个历史备份吗？当前版本会先自动备份一份。")
    ) {
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const restored: RuleDetail = await api(
        `/rules/${detail.id}/backups/${backupId}/restore`,
        "POST",
        {
          expectedFingerprint: detail.fingerprint,
          force,
        },
      );
      setDetail(restored);
      setContent(restored.content);
      setConflict(false);
      setPreviewBackup(null);
      setNotice("已恢复到所选备份版本");
    } catch (e: any) {
      setError(e.message);
      setConflict(e.code === "CONFLICT");
    } finally {
      setBusy(false);
    }
  }

  const totalTokens = useMemo(
    () => sources.reduce((sum, item) => sum + (item.estimatedTokens || 0), 0),
    [sources],
  );

  const isDirty = detail ? content !== detail.content : false;

  return (
    <>
      <nav className={styles.topNav} aria-label="主导航">
        <Link className={styles.navLink} to="/">
          Skill 创作
        </Link>
        <Link className={styles.navLink} to="/hooks">
          Hook 管理
        </Link>
        <Link
          className={`${styles.navLink} ${styles.navLinkActive}`}
          to="/rules"
        >
          Rules 规则
        </Link>
        <Link className={styles.navLink} to="/operations">
          操作记录
        </Link>
      </nav>

      <div className={styles.heading}>
        <div>
          <p className={styles.eyebrow}>AGENT RULES</p>
          <h1>Rules 规则资产</h1>
          <small>
            集中维护 CLAUDE.md、AGENTS.md、GEMINI.md、.cursorrules
            等常驻规则文件，监控上下文 Token 体积，保存前自动备份。
          </small>
        </div>
        <div className={styles.row}>
          <span className={styles.metricPill}>
            已登记 {sources.length} 份 · 估算总计 ~{totalTokens} tokens
          </span>
          <button disabled={busy} onClick={() => void refresh()}>
            刷新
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
        <summary>规则文件登记与项目扫描 · {sources.length} 个规则源</summary>
        <p>
          支持一键登记全局规则、扫描任意项目根目录自动发现规则文件，或手动添加单个规则文件路径。移除登记不会删除磁盘原文件。
        </p>

        {presets.length > 0 && (
          <div className={styles.presetGrid}>
            {presets.map((preset) => (
              <div className={styles.presetCard} key={preset.path}>
                <div>
                  <strong>{preset.label}</strong>
                  <span className={styles.eventBadge}>{preset.agent}</span>
                  <small>{preset.path}</small>
                  <small>
                    {preset.exists
                      ? "本机已检测到该文件"
                      : "文件尚未创建（保存时自动生成）"}
                  </small>
                </div>
                <button
                  disabled={busy || preset.registered}
                  onClick={() =>
                    void registerRule({
                      agent: preset.agent,
                      path: preset.path,
                      label: preset.label,
                      scope: preset.scope,
                    })
                  }
                >
                  {preset.registered ? "已登记" : "一键登记"}
                </button>
              </div>
            ))}
          </div>
        )}

        <form className={styles.row} onSubmit={handleScanProject}>
          <input
            aria-label="项目根目录"
            placeholder="输入项目根目录一键扫描规则文件，例如 ~/projects/my-app"
            value={scanDir}
            onChange={(e) => setScanDir(e.target.value)}
          />
          <button disabled={busy || !scanDir.trim()}>扫描项目规则</button>
        </form>

        {scanResults.length > 0 && (
          <div className={styles.scanResultBox}>
            <small>扫描目录：{scannedRoot}</small>
            {scanResults.map((item) => (
              <div className={styles.directory} key={item.path}>
                <div>
                  <strong>{item.relativePath}</strong>{" "}
                  <span className={styles.eventBadge}>
                    {item.agentDisplayName}
                  </span>{" "}
                  <small>
                    约 {item.estimatedTokens} tokens · {item.path}
                  </small>
                </div>
                <button
                  disabled={busy || item.registered}
                  onClick={() =>
                    void registerRule({
                      agent: item.agent,
                      path: item.path,
                      label: item.label,
                      scope: "project",
                    })
                  }
                >
                  {item.registered ? "已登记" : "登记"}
                </button>
              </div>
            ))}
          </div>
        )}

        <hr className={styles.divider} />

        <form
          className={styles.hookSourceForm}
          onSubmit={(e) => {
            e.preventDefault();
            if (!newPath.trim()) return;
            void registerRule({
              agent: newAgent,
              path: newPath.trim(),
              label: newLabel.trim() || undefined,
              scope: newScope,
            }).then(() => {
              setNewPath("");
              setNewLabel("");
            });
          }}
        >
          <select
            aria-label="Agent 类型"
            value={newAgent}
            onChange={(e) => setNewAgent(e.target.value as RuleAgentType)}
          >
            {agents.map((a) => (
              <option key={a.agent} value={a.agent}>
                {a.displayName}（{a.defaultFileHint}）
              </option>
            ))}
          </select>
          <select
            aria-label="作用范围"
            value={newScope}
            onChange={(e) =>
              setNewScope(e.target.value as "global" | "project")
            }
          >
            <option value="project">项目级</option>
            <option value="global">全局</option>
          </select>
          <input
            aria-label="规则文件路径"
            placeholder="输入绝对路径或 ~/ 路径，如 ~/my-repo/CLAUDE.md"
            value={newPath}
            onChange={(e) => setNewPath(e.target.value)}
            required
          />
          <input
            aria-label="显示名称"
            placeholder="备注名（可选）"
            value={newLabel}
            onChange={(e) => setNewLabel(e.target.value)}
          />
          <button className={styles.primary} disabled={busy || !newPath.trim()}>
            添加规则文件
          </button>
        </form>
      </details>

      <div className={styles.toolbar}>
        <input
          placeholder="搜索规则名称或路径…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void refresh();
          }}
        />
        <select
          aria-label="按 Agent 筛选"
          value={filterAgent}
          onChange={(e) => setFilterAgent(e.target.value)}
        >
          <option value="">全部 Agent</option>
          {agents.map((a) => (
            <option key={a.agent} value={a.agent}>
              {a.displayName}
            </option>
          ))}
        </select>
        <select
          aria-label="按范围筛选"
          value={filterScope}
          onChange={(e) => setFilterScope(e.target.value)}
        >
          <option value="">全部范围</option>
          <option value="global">全局</option>
          <option value="project">项目级</option>
        </select>
        <button disabled={busy} onClick={() => void refresh()}>
          筛选
        </button>
      </div>

      {sources.length === 0 ? (
        <div className={styles.empty}>
          <h2>还没有登记任何规则文件</h2>
          <p>
            点击上方的全局预设一键登记，或者输入你的项目目录自动扫描{" "}
            <code>CLAUDE.md</code> / <code>AGENTS.md</code> /{" "}
            <code>.cursorrules</code>。
          </p>
        </div>
      ) : (
        <div className={styles.rulesWorkspace}>
          <aside className={styles.rulesSidebar} aria-label="规则文件列表">
            {sources.map((item) => (
              <div
                key={item.id}
                className={`${styles.ruleListItem} ${
                  item.id === selectedId ? styles.ruleListItemActive : ""
                }`}
                onClick={() => {
                  if (
                    isDirty &&
                    item.id !== selectedId &&
                    !confirm("当前规则有未保存修改，切换将丢失草稿，继续？")
                  ) {
                    return;
                  }
                  setSelectedId(item.id);
                  void loadDetail(item.id);
                }}
              >
                <div className={styles.ruleListHeader}>
                  <strong>{item.label}</strong>
                  <span
                    className={
                      item.budgetLevel === "heavy"
                        ? styles.diagError
                        : item.budgetLevel === "watch"
                          ? styles.diagWarn
                          : styles.diagOk
                    }
                  >
                    ~{item.estimatedTokens} tok
                  </span>
                </div>
                <div className={styles.ruleListMeta}>
                  <span className={styles.eventBadge}>
                    {item.agentDisplayName}
                  </span>
                  <span className={styles.mirrorTag}>
                    {item.scope === "global" ? "全局" : "项目"}
                  </span>
                  {!item.exists && (
                    <span className={styles.conflictTag}>未创建</span>
                  )}
                </div>
                <small>{item.path}</small>
                <div className={styles.ruleListActions}>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation();
                      void removeRule(item);
                    }}
                  >
                    移除登记
                  </button>
                </div>
              </div>
            ))}
          </aside>

          <section className={styles.rulesEditorPane}>
            {detail ? (
              <>
                <div className={styles.rulesEditorHeader}>
                  <div>
                    <h2>
                      {detail.label}
                      {isDirty ? " *" : ""}
                    </h2>
                    <code>{detail.path}</code>
                  </div>
                  <div className={styles.row}>
                    <button
                      type="button"
                      disabled={busy || !detail.exists}
                      title={
                        detail.exists
                          ? "用系统默认编辑器打开此规则文件"
                          : "文件尚未创建，请先保存"
                      }
                      onClick={() => void openRuleInEditor()}
                    >
                      用默认编辑器打开
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setBackupsOpen((v) => !v)}
                    >
                      历史备份（{detail.backups.length}）
                    </button>
                    <button
                      type="button"
                      className={styles.primary}
                      disabled={busy}
                      onClick={() => void save()}
                    >
                      {busy
                        ? "保存中…"
                        : detail.exists
                          ? "保存规则"
                          : "创建并保存"}
                    </button>
                  </div>
                </div>

                <div className={styles.diagBar}>
                  <span>
                    状态：
                    <strong
                      className={
                        detail.budgetLevel === "heavy"
                          ? styles.diagError
                          : detail.budgetLevel === "watch"
                            ? styles.diagWarn
                            : styles.diagOk
                      }
                    >
                      {budgetLabel(detail.budgetLevel)}
                    </strong>
                  </span>
                  <span>估算 ~{detail.estimatedTokens} tokens</span>
                  <span>
                    {detail.lineCount} 行 · {detail.charCount} 字符
                  </span>
                  {detail.budgetLevel !== "ok" && (
                    <small>
                      规则文件通常会随每轮对话注入上下文，建议把长篇细节拆分到按需加载的
                      Skill。
                    </small>
                  )}
                </div>

                {conflict && (
                  <div className={styles.panel}>
                    <p>
                      磁盘上的规则文件已被外部修改，你当前的草稿仍保留在下方。
                    </p>
                    <button
                      onClick={() => {
                        if (confirm("重新读取磁盘版本会丢弃当前草稿，继续？")) {
                          void loadDetail(detail.id);
                        }
                      }}
                    >
                      读取磁盘版本
                    </button>{" "}
                    <button
                      onClick={() => {
                        if (confirm("确定用当前草稿覆盖磁盘上的最新内容？")) {
                          void save(true);
                        }
                      }}
                    >
                      强制覆盖
                    </button>
                  </div>
                )}

                {backupsOpen && (
                  <div className={styles.panel}>
                    <h3>最近备份（每次保存前自动保留最近 10 份）</h3>
                    {detail.backups.length === 0 ? (
                      <small>暂无历史备份，修改保存后会自动生成。</small>
                    ) : (
                      <div className={styles.backupList}>
                        {detail.backups.map((b) => (
                          <div className={styles.directory} key={b.id}>
                            <div>
                              <strong>
                                {new Date(b.createdAt).toLocaleString()}
                              </strong>
                              <small>
                                {b.lineCount} 行 · {b.size} 字节 · 指纹{" "}
                                {b.fingerprint.slice(0, 8)}
                              </small>
                            </div>
                            <div className={styles.row}>
                              <button
                                disabled={busy}
                                onClick={async () => {
                                  try {
                                    const entry = await api(
                                      `/rules/${detail.id}/backups/${b.id}`,
                                    );
                                    setPreviewBackup(entry);
                                  } catch (e: any) {
                                    setError(e.message);
                                  }
                                }}
                              >
                                预览
                              </button>
                              <button
                                disabled={busy}
                                onClick={() => void restoreBackup(b.id)}
                              >
                                恢复此版本
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                    {previewBackup && (
                      <div className={styles.backupPreview}>
                        <div className={styles.directory}>
                          <strong>
                            备份预览：
                            {new Date(previewBackup.createdAt).toLocaleString()}
                          </strong>
                          <button onClick={() => setPreviewBackup(null)}>
                            关闭预览
                          </button>
                        </div>
                        <pre>{previewBackup.content}</pre>
                      </div>
                    )}
                  </div>
                )}

                <Suspense fallback={<p>正在加载编辑器…</p>}>
                  <Editor
                    content={content}
                    onChange={setContent}
                    ariaLabel="规则文件内容"
                  />
                </Suspense>
              </>
            ) : (
              <div className={styles.empty}>
                <p>请从左侧选择一份规则文件进行查看与编辑。</p>
              </div>
            )}
          </section>
        </div>
      )}
    </>
  );
}

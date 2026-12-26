import React, { Suspense, lazy, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  BrowserRouter,
  Link,
  Route,
  Routes,
  useNavigate,
  useParams,
} from "react-router-dom";
import YAML from "yaml";
import styles from "./style.module.css";
import ImportPanel from "./ImportPanel";
import HooksPage from "./HooksPage";
import RulesPage from "./RulesPage";
const Editor = lazy(() => import("./Editor"));

async function api(url: string, method = "GET", body?: unknown) {
  const response = await fetch(`/api${url}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const value = await response.json();
  if (!response.ok)
    throw Object.assign(new Error(value.error.message), {
      code: value.error.code,
    });
  return value.data;
}
function ErrorBox({ error }: { error: string }) {
  return error ? (
    <p role="alert" className={styles.error}>
      {error}
    </p>
  ) : null;
}
function hasChinese(value: string) {
  return /[\u3400-\u9fff]/.test(value);
}
function List() {
  const [data, setData] = useState<any>({
    skills: [],
    availableTags: [],
    errors: [],
  });
  const [directories, setDirectories] = useState<any[]>([]);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState("modifiedAt:desc");
  const [directoryFilter, setDirectoryFilter] = useState("");
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [tagFilter, setTagFilter] = useState("");
  const [diagnosticFilter, setDiagnosticFilter] = useState("");
  const [directory, setDirectory] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>([]);
  const [exportOpen, setExportOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [exportPreview, setExportPreview] = useState<any>(null);
  const [copyOpen, setCopyOpen] = useState(false);
  const [copyTargets, setCopyTargets] = useState<string[]>([]);
  const [copyMode, setCopyMode] = useState("skill_md_only");
  const [copyPreview, setCopyPreview] = useState<any[]>([]);
  const [copyDecisions, setCopyDecisions] = useState<Record<string, string>>(
    {},
  );
  const [copyResults, setCopyResults] = useState<any[]>([]);
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncSource, setSyncSource] = useState("");
  const [syncTargets, setSyncTargets] = useState<string[]>([]);
  const [syncPreview, setSyncPreview] = useState<any[]>([]);
  const [syncDecisions, setSyncDecisions] = useState<Record<string, string>>(
    {},
  );
  const [syncResults, setSyncResults] = useState<any[]>([]);
  async function refresh(
    overrides?: Partial<{
      directoryFilter: string;
      favoriteOnly: boolean;
      tagFilter: string;
      diagnosticFilter: string;
    }>,
  ) {
    const nextDir = overrides?.directoryFilter ?? directoryFilter;
    const nextFav = overrides?.favoriteOnly ?? favoriteOnly;
    const nextTag = overrides?.tagFilter ?? tagFilter;
    const nextDiag = overrides?.diagnosticFilter ?? diagnosticFilter;
    setBusy(true);
    setError("");
    setExportPreview(null);
    try {
      const params = new URLSearchParams({
        query,
        sort,
      });
      if (nextDir) params.set("directoryId", nextDir);
      if (nextFav) params.set("favorite", "true");
      if (nextTag) params.set("tag", nextTag);
      if (nextDiag) params.set("diagnostic", nextDiag);
      const [skills, dirs] = await Promise.all([
        api(`/skills?${params.toString()}`),
        api("/directories"),
      ]);
      setData(skills);
      setDirectories(dirs);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function toggleFavorite(skill: any) {
    try {
      await api(`/skills/${skill.skillId}/meta`, "PUT", {
        favorite: !skill.favorite,
      });
      await refresh();
    } catch (e: any) {
      setError(e.message);
    }
  }
  useEffect(() => {
    void refresh();
  }, []);
  const selectedSkills = data.skills.filter((skill: any) =>
    selectedSkillIds.includes(skill.skillId),
  );
  const selectedSourceDirectories = new Set(
    selectedSkills.map((skill: any) => skill.directoryId),
  );
  async function previewExport() {
    setBusy(true);
    setError("");
    try {
      setExportPreview(
        await api("/skills/export/preview", "POST", {
          skillIds: selectedSkills.map((skill: any) => skill.skillId),
        }),
      );
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function downloadExport() {
    if (!exportPreview) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/skills/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          skillIds: selectedSkills.map((skill: any) => skill.skillId),
          expectedFingerprint: exportPreview.fingerprint,
        }),
      });
      if (!response.ok) {
        const value = await response.json();
        throw new Error(value.error?.message || "导出失败");
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = "skills-share.zip";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e: any) {
      setError(e.message);
      setExportPreview(null);
    } finally {
      setBusy(false);
    }
  }
  const decisionKey = (skillId: string, directoryId: string) =>
    `${skillId}:${directoryId}`;
  async function previewCopy() {
    setBusy(true);
    setError("");
    try {
      const value = await api("/skills/copy/preview", "POST", {
        skillIds: selectedSkillIds,
        targetDirectoryIds: copyTargets,
      });
      setCopyPreview(value.items);
      setCopyDecisions(
        Object.fromEntries(
          value.items
            .filter((item: any) => item.conflict)
            .map((item: any) => [
              decisionKey(item.skillId, item.targetDirectoryId),
              "",
            ]),
        ),
      );
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function executeCopy() {
    setBusy(true);
    setError("");
    try {
      const decisions = copyPreview
        .filter((item: any) => item.conflict)
        .map((item: any) => ({
          skillId: item.skillId,
          targetDirectoryId: item.targetDirectoryId,
          action:
            copyDecisions[decisionKey(item.skillId, item.targetDirectoryId)],
        }));
      const value = await api("/skills/copy", "POST", {
        skillIds: selectedSkillIds,
        targetDirectoryIds: copyTargets,
        mode: copyMode,
        decisions,
      });
      setCopyResults(value.results);
      setSelectedSkillIds([]);
      await refresh();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  const syncDecisionKey = (sourceSkillId: string, targetDirectoryId: string) =>
    `${sourceSkillId}:${targetDirectoryId}`;
  async function previewSync() {
    setBusy(true);
    setError("");
    try {
      const value = await api("/skills/sync/preview", "POST", {
        sourceDirectoryId: syncSource,
        targetDirectoryIds: syncTargets,
      });
      setSyncPreview(value.items);
      setSyncDecisions(
        Object.fromEntries(
          value.items
            .filter((item: any) => item.match)
            .map((item: any) => [
              syncDecisionKey(item.sourceSkillId, item.targetDirectoryId),
              "",
            ]),
        ),
      );
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function executeSync() {
    setBusy(true);
    setError("");
    try {
      const value = await api("/skills/sync", "POST", {
        sourceDirectoryId: syncSource,
        targetDirectoryIds: syncTargets,
        decisions: syncPreview
          .filter((item: any) => item.match)
          .map((item: any) => ({
            sourceSkillId: item.sourceSkillId,
            targetDirectoryId: item.targetDirectoryId,
            action:
              syncDecisions[
                syncDecisionKey(item.sourceSkillId, item.targetDirectoryId)
              ],
          })),
      });
      setSyncResults(value.results);
      await refresh();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <nav className={styles.topNav} aria-label="主导航">
        <Link className={`${styles.navLink} ${styles.navLinkActive}`} to="/">
          Skill 创作
        </Link>
        <Link className={styles.navLink} to="/hooks">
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
          <p className={styles.eyebrow}>AGENT 行为资产工作台</p>
          <h1>Skill 创作工坊</h1>
          <p>登记本机或项目目录，原地编辑、体检、备份并安全分享你的 Skill。</p>
        </div>
        <div className={styles.row}>
          <Link to="/operations">操作记录</Link>
          <button disabled={busy} onClick={() => setImportOpen(true)}>
            导入分享包
          </button>
          <button
            disabled={!selectedSkills.length || busy}
            onClick={() => {
              setExportOpen(true);
              setExportPreview(null);
            }}
          >
            导出分享包
            {selectedSkills.length ? `（${selectedSkills.length}）` : ""}
          </button>
          <button
            disabled={!selectedSkills.length || busy}
            onClick={() => {
              if (selectedSourceDirectories.size !== 1) {
                setError("请选择同一来源目录的 Skill 后再复制");
                return;
              }
              setCopyOpen(true);
              setCopyPreview([]);
              setCopyDecisions({});
              setCopyResults([]);
            }}
          >
            复制 Skill
            {selectedSkills.length ? `（${selectedSkills.length}）` : ""}
          </button>
          <button
            disabled={busy || !directories.some((item) => item.available)}
            onClick={() => {
              setSyncOpen(true);
              setSyncSource("");
              setSyncTargets([]);
              setSyncPreview([]);
              setSyncDecisions({});
              setSyncResults([]);
            }}
          >
            同步 Skill
          </button>
          <Link className={styles.primary} to="/create">
            ＋ 新建 Skill
          </Link>
        </div>
      </div>
      <details className={styles.panel} open={directories.length === 0}>
        <summary>目录管理 · {directories.length} 个目录</summary>
        <p>添加本机 Skill 根目录后，扫描其中的直接子目录。</p>
        <form
          className={styles.row}
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await api("/directories", "POST", { path: directory });
              setDirectory("");
              await refresh();
            } catch (e: any) {
              setError(e.message);
            }
          }}
        >
          <input
            aria-label="Skill 根目录"
            placeholder="输入绝对路径，例如 ~/my-skills"
            value={directory}
            onChange={(e) => setDirectory(e.target.value)}
            required
          />
          <button>登记目录</button>
        </form>
        {directories.map((d) => (
          <div className={styles.directory} key={d.directoryId}>
            <span>
              {d.path}
              {!d.available && (
                <small className={styles.error}> · {d.error}</small>
              )}
            </span>
            <button
              onClick={async () => {
                if (!confirm("移除目录登记？磁盘文件会保留。")) return;
                try {
                  await api(`/directories/${d.directoryId}`, "DELETE");
                  await refresh();
                } catch (e: any) {
                  setError(e.message);
                }
              }}
            >
              移除登记
            </button>
          </div>
        ))}
      </details>
      <form
        className={styles.toolbar}
        onSubmit={(e) => {
          e.preventDefault();
          void refresh();
        }}
      >
        <input
          aria-label="搜索 Skill"
          placeholder="搜索名称或描述…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select
          aria-label="排序"
          value={sort}
          onChange={(e) => setSort(e.target.value)}
        >
          <option value="modifiedAt:desc">最近修改优先</option>
          <option value="modifiedAt:asc">最早修改优先</option>
        </select>
        <select
          aria-label="目录筛选"
          value={directoryFilter}
          onChange={(e) => {
            setDirectoryFilter(e.target.value);
            void refresh({ directoryFilter: e.target.value });
          }}
        >
          <option value="">全部目录</option>
          {directories.map((d) => (
            <option key={d.directoryId} value={d.directoryId}>
              {d.path}
              {!d.available ? "（不可用）" : ""}
            </option>
          ))}
        </select>
        <select
          aria-label="标签筛选"
          value={tagFilter}
          onChange={(e) => {
            setTagFilter(e.target.value);
            void refresh({ tagFilter: e.target.value });
          }}
        >
          <option value="">全部标签</option>
          {(data.availableTags || []).map((tag: string) => (
            <option key={tag} value={tag}>
              #{tag}
            </option>
          ))}
        </select>
        <select
          aria-label="体检状态筛选"
          value={diagnosticFilter}
          onChange={(e) => {
            setDiagnosticFilter(e.target.value);
            void refresh({ diagnosticFilter: e.target.value });
          }}
        >
          <option value="">全部体检状态</option>
          <option value="healthy">规范通过</option>
          <option value="warning">建议完善</option>
          <option value="error">存在异常</option>
        </select>
        <button
          type="button"
          className={favoriteOnly ? styles.primary : ""}
          onClick={() => {
            const next = !favoriteOnly;
            setFavoriteOnly(next);
            void refresh({ favoriteOnly: next });
          }}
        >
          {favoriteOnly ? "★ 仅看收藏" : "☆ 仅看收藏"}
        </button>
        <button disabled={busy}>{busy ? "扫描中…" : "搜索 / 刷新"}</button>
      </form>
      <ErrorBox error={error} />
      {importOpen && (
        <ImportPanel
          directories={directories}
          onClose={() => setImportOpen(false)}
          onImported={() => refresh()}
        />
      )}
      {exportOpen && (
        <section className={styles.panel}>
          <div className={styles.copyHeader}>
            <div>
              <h2>导出 {selectedSkills.length} 个 Skill</h2>
              <p>
                使用每个 Skill 的默认来源，打包完整目录；根 Skill 只打包
                SKILL.md。
              </p>
            </div>
            <button
              onClick={() => {
                setExportOpen(false);
                setExportPreview(null);
              }}
            >
              关闭
            </button>
          </div>
          <p>
            下载前请检查文件清单，确认其中没有不想分享的指令、脚本或个人信息。
          </p>
          {!exportPreview ? (
            <button
              className={styles.primary}
              disabled={!selectedSkills.length || busy}
              onClick={() => void previewExport()}
            >
              {busy ? "检查中…" : "预览文件清单"}
            </button>
          ) : (
            <>
              <p>
                {exportPreview.skillCount} 个 Skill，
                {exportPreview.files.length} 个文件，
                {exportPreview.totalBytes.toLocaleString("zh-CN")} 字节
              </p>
              <div className={styles.exportList}>
                {exportPreview.files.map((file: any) => (
                  <code key={file.path}>{file.path}</code>
                ))}
              </div>
              {exportPreview.excluded.length > 0 && (
                <details>
                  <summary>
                    已排除 {exportPreview.excluded.length} 个私有或生成文件
                  </summary>
                  <div className={styles.exportList}>
                    {exportPreview.excluded.map((file: any) => (
                      <code key={file.path}>{file.path}</code>
                    ))}
                  </div>
                </details>
              )}
              <button
                className={styles.primary}
                disabled={busy}
                onClick={() => void downloadExport()}
              >
                {busy ? "打包中…" : "下载 ZIP"}
              </button>
            </>
          )}
        </section>
      )}
      {syncOpen && (
        <section className={styles.panel}>
          <div className={styles.copyHeader}>
            <div>
              <h2>同步同名 Skill</h2>
              <p>只同步目标目录中已经存在的相同 Skill，不会创建缺失项。</p>
            </div>
            <button
              onClick={() => {
                setSyncOpen(false);
                setSyncPreview([]);
                setSyncResults([]);
              }}
            >
              关闭
            </button>
          </div>
          <label>
            源目录
            <select
              value={syncSource}
              onChange={(event) => {
                setSyncSource(event.target.value);
                setSyncPreview([]);
                setSyncResults([]);
              }}
            >
              <option value="">请选择源目录</option>
              {directories.map((directory: any) => (
                <option
                  key={directory.directoryId}
                  value={directory.directoryId}
                  disabled={!directory.available}
                >
                  {directory.path}
                  {!directory.available ? "（不可用）" : ""}
                </option>
              ))}
            </select>
          </label>
          <label>
            目标目录
            <select
              multiple
              required
              size={Math.min(Math.max(directories.length, 2), 5)}
              value={syncTargets}
              onChange={(event) => {
                setSyncTargets(
                  Array.from(
                    event.target.selectedOptions,
                    (option) => option.value,
                  ),
                );
                setSyncPreview([]);
                setSyncResults([]);
              }}
            >
              {directories.map((directory: any) => (
                <option
                  key={directory.directoryId}
                  value={directory.directoryId}
                  disabled={
                    !directory.available || directory.directoryId === syncSource
                  }
                >
                  {directory.path}
                  {!directory.available ? "（不可用）" : ""}
                </option>
              ))}
            </select>
          </label>
          {!syncPreview.length ? (
            <button
              className={styles.primary}
              disabled={!syncSource || !syncTargets.length || busy}
              onClick={() => void previewSync()}
            >
              {busy ? "检查中…" : "检查可同步项"}
            </button>
          ) : (
            <>
              <div className={styles.conflicts}>
                <h3>同步预览</h3>
                {syncPreview.map((item: any) => {
                  const key = syncDecisionKey(
                    item.sourceSkillId,
                    item.targetDirectoryId,
                  );
                  return (
                    <label className={styles.conflict} key={key}>
                      <span>
                        {item.skillName} → {item.targetPath || "目标缺失"}
                        {!item.match ? "（跳过）" : ""}
                      </span>
                      {item.match ? (
                        <select
                          value={syncDecisions[key] || ""}
                          onChange={(event) =>
                            setSyncDecisions({
                              ...syncDecisions,
                              [key]: event.target.value,
                            })
                          }
                        >
                          <option value="">请选择</option>
                          <option value="skip">跳过</option>
                          <option value="overwrite">覆盖</option>
                          <option value="cancel">取消</option>
                        </select>
                      ) : null}
                    </label>
                  );
                })}
              </div>
              <button
                className={styles.primary}
                disabled={
                  busy ||
                  syncPreview.some(
                    (item: any) =>
                      item.match &&
                      !syncDecisions[
                        syncDecisionKey(
                          item.sourceSkillId,
                          item.targetDirectoryId,
                        )
                      ],
                  )
                }
                onClick={() => void executeSync()}
              >
                {busy ? "同步中…" : "开始同步"}
              </button>
            </>
          )}
          {syncResults.length > 0 && (
            <div className={styles.copyResults}>
              <h3>同步结果</h3>
              {syncResults.map((item: any) => (
                <p key={`${item.sourceSkillId}:${item.directoryId}`}>
                  <span className={styles[item.status] || styles.invalid}>
                    {item.status === "success"
                      ? "成功"
                      : item.status === "skipped"
                        ? "已跳过"
                        : item.status === "cancelled"
                          ? "已取消"
                          : "失败"}
                  </span>{" "}
                  {item.targetPath}：{item.message}
                </p>
              ))}
            </div>
          )}
        </section>
      )}
      {copyOpen && (
        <section className={styles.panel}>
          <div className={styles.copyHeader}>
            <div>
              <h2>复制 {selectedSkills.length} 个 Skill</h2>
              <p>选择已登记的目标目录；默认只复制 SKILL.md。</p>
            </div>
            <button
              onClick={() => {
                setCopyOpen(false);
                setCopyPreview([]);
                setCopyResults([]);
              }}
            >
              关闭
            </button>
          </div>
          <label>
            目标目录
            <select
              multiple
              required
              size={Math.min(Math.max(directories.length, 2), 5)}
              value={copyTargets}
              onChange={(event) => {
                setCopyTargets(
                  Array.from(
                    event.target.selectedOptions,
                    (option) => option.value,
                  ),
                );
                setCopyPreview([]);
                setCopyResults([]);
              }}
            >
              {directories.map((directory: any) => (
                <option
                  key={directory.directoryId}
                  value={directory.directoryId}
                  disabled={!directory.available}
                >
                  {directory.path}
                  {!directory.available ? "（不可用）" : ""}
                </option>
              ))}
            </select>
          </label>
          <fieldset className={styles.copyMode}>
            <legend>复制方式</legend>
            <label>
              <input
                type="radio"
                value="skill_md_only"
                checked={copyMode === "skill_md_only"}
                onChange={(event) => setCopyMode(event.target.value)}
              />
              仅复制 SKILL.md（默认）
            </label>
            <label>
              <input
                type="radio"
                value="full_directory"
                checked={copyMode === "full_directory"}
                onChange={(event) => setCopyMode(event.target.value)}
              />
              复制完整 Skill 目录
            </label>
          </fieldset>
          {!copyPreview.length ? (
            <button
              className={styles.primary}
              disabled={!copyTargets.length || busy}
              onClick={() => void previewCopy()}
            >
              {busy ? "检查中…" : "检查冲突"}
            </button>
          ) : (
            <>
              {copyPreview.some((item: any) => item.conflict) && (
                <div className={styles.conflicts}>
                  <h3>发现同名 Skill</h3>
                  {copyPreview
                    .filter((item: any) => item.conflict)
                    .map((item: any) => {
                      const skill = selectedSkills.find(
                        (candidate: any) => candidate.skillId === item.skillId,
                      );
                      const key = decisionKey(
                        item.skillId,
                        item.targetDirectoryId,
                      );
                      return (
                        <label className={styles.conflict} key={key}>
                          <span>
                            {skill?.name || skill?.directoryName} →{" "}
                            {item.targetPath}
                          </span>
                          <select
                            value={copyDecisions[key] || ""}
                            onChange={(event) =>
                              setCopyDecisions({
                                ...copyDecisions,
                                [key]: event.target.value,
                              })
                            }
                          >
                            <option value="">请选择</option>
                            <option value="skip">跳过</option>
                            <option value="overwrite">覆盖</option>
                            <option value="cancel">取消</option>
                          </select>
                        </label>
                      );
                    })}
                </div>
              )}
              <button
                className={styles.primary}
                disabled={
                  busy ||
                  copyPreview.some(
                    (item: any) =>
                      item.conflict &&
                      !copyDecisions[
                        decisionKey(item.skillId, item.targetDirectoryId)
                      ],
                  )
                }
                onClick={() => void executeCopy()}
              >
                {busy ? "复制中…" : "开始复制"}
              </button>
            </>
          )}
          {copyResults.length > 0 && (
            <div className={styles.copyResults}>
              <h3>复制结果</h3>
              {copyResults.map((item: any) => (
                <p key={`${item.skillId}:${item.directoryId}`}>
                  <span className={styles[item.status] || styles.invalid}>
                    {item.status === "success"
                      ? "成功"
                      : item.status === "skipped"
                        ? "已跳过"
                        : item.status === "cancelled"
                          ? "已取消"
                          : "失败"}
                  </span>{" "}
                  {item.targetPath}
                  {item.message ? `：${item.message}` : ""}
                </p>
              ))}
            </div>
          )}
        </section>
      )}
      {data.errors.map((e: any) => (
        <ErrorBox key={e.path} error={`${e.path}：${e.message}`} />
      ))}
      <div className={styles.grid}>
        {data.skills.map((s: any) => (
          <article className={styles.card} key={s.skillId}>
            <div className={styles.cardTopRow}>
              <label className={styles.cardSelection}>
                <input
                  type="checkbox"
                  checked={selectedSkillIds.includes(s.skillId)}
                  onChange={(event) => {
                    setSelectedSkillIds(
                      event.target.checked
                        ? [...selectedSkillIds, s.skillId]
                        : selectedSkillIds.filter((id) => id !== s.skillId),
                    );
                    setExportPreview(null);
                  }}
                />
                选择
              </label>
              <button
                type="button"
                aria-label={s.favorite ? "取消收藏" : "收藏 Skill"}
                className={`${styles.starButton} ${
                  s.favorite ? styles.starActive : ""
                }`}
                onClick={() => void toggleFavorite(s)}
              >
                {s.favorite ? "★" : "☆"}
              </button>
            </div>
            <Link className={styles.cardLink} to={`/skills/${s.skillId}`}>
              <div className={styles.cardBadges}>
                <span
                  className={
                    s.fileStatus === "invalid" || s.diagnosticStatus === "error"
                      ? styles.invalid
                      : s.diagnosticStatus === "warning"
                        ? styles.conflictTag
                        : styles.badge
                  }
                >
                  {s.fileStatus === "invalid" || s.diagnosticStatus === "error"
                    ? "需要修复"
                    : s.diagnosticStatus === "warning"
                      ? "建议完善"
                      : "规范通过"}
                </span>
                {typeof s.estimatedTokens === "number" && (
                  <span className={styles.tokenBadge}>
                    ~{s.estimatedTokens} tok
                  </span>
                )}
              </div>
              <h2>{s.name}</h2>
              <p>{s.description || "暂无描述"}</p>
              {s.tags?.length > 0 && (
                <div className={styles.tagRow}>
                  {s.tags.map((tag: string) => (
                    <span className={styles.tagChip} key={tag}>
                      #{tag}
                    </span>
                  ))}
                </div>
              )}
              <span className={styles.usageCount}>
                使用于 {s.instances?.length || 1} 个目录
              </span>
              <code>{s.realPath}</code>
              {s.parseError && (
                <p className={styles.error}>{s.parseError.message}</p>
              )}
              <small>
                {s.modifiedAt
                  ? new Date(s.modifiedAt).toLocaleString("zh-CN")
                  : "修改时间不可用"}
              </small>
            </Link>
          </article>
        ))}
      </div>
      {!busy && data.skills.length === 0 && (
        <div className={styles.empty}>
          <h2>
            {directories.length ? "没有找到 Skill" : "从登记一个目录开始"}
          </h2>
          <p>
            {directories.length
              ? "目录的直接子目录需包含 SKILL.md，也可以新建一个 Skill。"
              : "展开目录管理，输入你希望管理的 Skill 根目录。"}
          </p>
        </div>
      )}
    </>
  );
}
function Operations() {
  const [operations, setOperations] = useState<any[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [limit, setLimit] = useState(10);
  async function load(nextLimit = limit) {
    setBusy(true);
    setError("");
    try {
      const value = await api(`/operations?limit=${nextLimit}`);
      setOperations(value.operations);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void load();
  }, []);
  const operationName: Record<string, string> = {
    create: "创建",
    read: "查看",
    update: "修改",
    restore: "备份恢复",
    meta_update: "收藏/标签更新",
    delete: "移除登记",
    copy: "复制",
    sync: "同步",
    import: "导入",
    hook_source_add: "登记 Hook 源",
    hook_source_remove: "移除 Hook 源",
    hook_create: "新建 Hook",
    hook_update: "修改 Hook",
    hook_toggle: "启停 Hook",
    hook_delete: "删除 Hook",
    rule_source_add: "登记 Rules 规则",
    rule_source_remove: "移除 Rules 登记",
    rule_update: "修改 Rules 规则",
    rule_restore: "恢复 Rules 备份",
  };
  const statusName: Record<string, string> = {
    success: "成功",
    failed: "失败",
    rolled_back: "已回滚",
    skipped: "已跳过",
    cancelled: "已取消",
  };
  return (
    <>
      <nav className={styles.topNav} aria-label="主导航">
        <Link className={styles.navLink} to="/">
          Skill 创作
        </Link>
        <Link className={styles.navLink} to="/hooks">
          Hook 管理
        </Link>
        <Link className={styles.navLink} to="/rules">
          Rules 规则
        </Link>
        <Link
          className={`${styles.navLink} ${styles.navLinkActive}`}
          to="/operations"
        >
          操作记录
        </Link>
      </nav>
      <div className={styles.heading}>
        <div>
          <p className={styles.eyebrow}>本机操作留痕</p>
          <h1>操作记录</h1>
          <p>按时间倒序查看创建、修改、复制和目录登记变更。</p>
        </div>
        <div className={styles.row}>
          <label className={styles.operationLimit}>
            最近
            <select
              value={limit}
              onChange={(event) => {
                const nextLimit = Number(event.target.value);
                setLimit(nextLimit);
                void load(nextLimit);
              }}
            >
              {[10, 20, 50, 100].map((option) => (
                <option key={option} value={option}>
                  {option} 条
                </option>
              ))}
            </select>
          </label>
          <button disabled={busy} onClick={() => void load()}>
            {busy ? "刷新中…" : "刷新"}
          </button>
        </div>
      </div>
      <ErrorBox error={error} />
      <section className={styles.operationList}>
        {operations.map((item) => (
          <article className={styles.operation} key={item.id}>
            <div className={styles.operationHeader}>
              <strong>{operationName[item.operation] || item.operation}</strong>
              <span className={styles[item.status] || styles.invalid}>
                {statusName[item.status] || item.status}
              </span>
              <time>{new Date(item.createdAt).toLocaleString("zh-CN")}</time>
            </div>
            {item.path && <code>{item.path}</code>}
            {item.message && <p>{item.message}</p>}
            {item.errorCode && <small>错误码：{item.errorCode}</small>}
          </article>
        ))}
        {!busy && operations.length === 0 && (
          <div className={styles.empty}>
            <h2>还没有操作记录</h2>
            <p>创建、修改、复制或移除登记后，记录会显示在这里。</p>
          </div>
        )}
      </section>
    </>
  );
}
function Detail() {
  const { skillId } = useParams();
  const [detail, setDetail] = useState<any>();
  const [content, setContent] = useState("");
  const [description, setDescription] = useState("");
  const [originalDescription, setOriginalDescription] = useState("");
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [usagePanelOpen, setUsagePanelOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<"editor" | "files" | "backups">(
    "editor",
  );
  const [tagInput, setTagInput] = useState("");
  const [selectedAuxPath, setSelectedAuxPath] = useState("");
  const [auxFileContent, setAuxFileContent] = useState<any>(null);
  const [auxBusy, setAuxBusy] = useState(false);
  const [previewBackup, setPreviewBackup] = useState<any>(null);
  const primaryUsage = detail?.directoryUsages.find(
    (usage: any) => usage.status === "primary",
  );
  async function load() {
    try {
      const value = await api(`/skills/${skillId}`);
      setDetail(value);
      setContent(value.content);
      const sourceDescription = value.description || "";
      setOriginalDescription(sourceDescription);
      setDescription(hasChinese(sourceDescription) ? sourceDescription : "");
      setConflict(false);
      setPreviewBackup(null);
      setError("");
    } catch (e: any) {
      setError(e.message);
    }
  }
  async function updateMeta(patch: { favorite?: boolean; tags?: string[] }) {
    setBusy(true);
    setError("");
    try {
      const res = await api(`/skills/${skillId}/meta`, "PUT", patch);
      setDetail((prev: any) =>
        prev ? { ...prev, favorite: res.favorite, tags: res.tags } : prev,
      );
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function openInExternalEditor(relativePath?: string) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const res = await api(
        `/skills/${skillId}/open`,
        "POST",
        relativePath ? { relativePath } : {},
      );
      setMessage(`已调用系统默认编辑器打开：${res.path}`);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function openAuxFile(relPath: string) {
    setSelectedAuxPath(relPath);
    setAuxBusy(true);
    setError("");
    try {
      const res = await api(
        `/skills/${skillId}/files?path=${encodeURIComponent(relPath)}`,
      );
      setAuxFileContent(res);
    } catch (e: any) {
      setError(e.message);
      setAuxFileContent(null);
    } finally {
      setAuxBusy(false);
    }
  }
  async function restoreBackup(backupId: string, force = false) {
    if (
      !detail ||
      (!force &&
        !confirm("确定恢复到这个历史备份吗？当前版本会先自动备份一份。"))
    )
      return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const restored = await api(
        `/skills/${skillId}/backups/${backupId}/restore`,
        "POST",
        {
          expectedFingerprint: detail.fingerprint,
          force,
        },
      );
      setContent(restored.content);
      setDetail((prev: any) =>
        prev
          ? {
              ...prev,
              content: restored.content,
              fingerprint: restored.fingerprint,
              backups: restored.backups,
              diagnostics: restored.diagnostics,
            }
          : prev,
      );
      setConflict(false);
      setPreviewBackup(null);
      setActiveTab("editor");
      setMessage("已恢复到所选历史备份");
    } catch (e: any) {
      setError(e.message);
      setConflict(e.code === "CONFLICT");
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void load();
  }, [skillId]);
  async function save(force = false) {
    setBusy(true);
    setMessage("");
    try {
      const value = await api(`/skills/${skillId}`, "PUT", {
        content,
        description,
        expectedFingerprint: detail.fingerprint,
        force,
      });
      const results = new Map<string, { status: string; fingerprint?: string }>(
        (value.sync || []).map((item: any) => [item.directoryId, item]),
      );
      setDetail({
        ...detail,
        fingerprint: value.fingerprint,
        backups: value.backups ?? detail.backups,
        diagnostics: value.diagnostics ?? detail.diagnostics,
        directoryUsages: detail.directoryUsages.map((usage: any) => {
          const result = results.get(usage.directoryId);
          if (result?.status !== "synced" && result?.status !== "conflict")
            return usage;
          return {
            ...usage,
            status: result.status,
            instance: {
              ...usage.instance,
              fingerprint: result.fingerprint ?? value.fingerprint,
            },
          };
        }),
      });
      setConflict(false);
      setError("");
      const conflicts = (value.sync || []).filter(
        (item: any) => item.status === "conflict",
      ).length;
      setMessage(
        conflicts
          ? `主 Skill 保存成功，${conflicts} 个副本存在冲突`
          : value.sync?.length
            ? "保存成功，其他目录已同步"
            : "保存成功",
      );
    } catch (e: any) {
      setError(e.message);
      setConflict(e.code === "CONFLICT");
    } finally {
      setBusy(false);
    }
  }
  async function syncFromPrimary(usage: any) {
    if (
      !primaryUsage ||
      !confirm(
        `用主目录已保存的 SKILL.md 覆盖这个副本？\n\n来源（主文件）：${primaryUsage.skillPath}\n覆盖目标（副本）：${usage.skillPath}`,
      )
    )
      return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const { fingerprint } = await api(
        `/skills/${skillId}/sync-from-primary`,
        "POST",
        {
          targetDirectoryId: usage.directoryId,
          primaryDirectoryId: primaryUsage.directoryId,
          expectedTargetFingerprint: usage.instance.fingerprint,
          expectedPrimaryFingerprint: detail.fingerprint,
        },
      );
      setDetail({
        ...detail,
        directoryUsages: detail.directoryUsages.map((item: any) =>
          item.directoryId === usage.directoryId
            ? {
                ...item,
                status: "synced",
                instance: { ...item.instance, fingerprint },
              }
            : item,
        ),
      });
      setMessage("已从主目录同步到所选副本");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Link to="/">← 返回列表</Link>
      <div className={styles.heading}>
        <div>
          <p className={styles.eyebrow}>SKILL 创作工坊</p>
          <h1>{detail?.name || "Skill 详情"}</h1>
          <code>{detail?.realPath}</code>
        </div>
        <div className={styles.row}>
          {detail && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void openInExternalEditor()}
              >
                用默认编辑器打开
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void updateMeta({ favorite: !detail.favorite })}
              >
                {detail.favorite ? "★ 已收藏" : "☆ 收藏"}
              </button>
            </>
          )}
          <button
            className={styles.primary}
            disabled={!detail || busy}
            onClick={() => void save()}
          >
            {busy ? "保存中…" : "保存修改"}
          </button>
        </div>
      </div>
      <ErrorBox error={error} />
      {message && <p role="status">{message}</p>}
      {detail && (
        <section className={styles.workshopMeta}>
          <div className={styles.diagBar}>
            <span>
              规范体检：
              <strong
                className={
                  detail.diagnostics?.status === "error"
                    ? styles.diagError
                    : detail.diagnostics?.status === "warning"
                      ? styles.diagWarn
                      : styles.diagOk
                }
              >
                {detail.diagnostics?.score ?? 100} 分（
                {detail.diagnostics?.status === "error"
                  ? "存在异常"
                  : detail.diagnostics?.status === "warning"
                    ? "建议完善"
                    : "规范通过"}
                ）
              </strong>
            </span>
            <span>估算 ~{detail.diagnostics?.estimatedTokens ?? 0} tokens</span>
            <span>
              {detail.diagnostics?.lineCount ?? 0} 行 ·{" "}
              {detail.diagnostics?.charCount ?? 0} 字符
            </span>
            <span>辅助文件 {detail.auxiliaryFiles?.length ?? 0} 个</span>
            <span>自动备份 {detail.backups?.length ?? 0} 份</span>
          </div>
          {detail.diagnostics?.issues?.length > 0 && (
            <details className={styles.diagDetails}>
              <summary>
                查看 {detail.diagnostics.issues.length} 条优化建议
              </summary>
              <ul>
                {detail.diagnostics.issues.map((issue: any, idx: number) => (
                  <li key={`${issue.code}-${idx}`}>
                    <span
                      className={
                        issue.level === "error"
                          ? styles.diagError
                          : issue.level === "warning"
                            ? styles.diagWarn
                            : styles.eventBadge
                      }
                    >
                      {issue.level === "error"
                        ? "错误"
                        : issue.level === "warning"
                          ? "建议"
                          : "提示"}
                    </span>{" "}
                    {issue.message}
                  </li>
                ))}
              </ul>
            </details>
          )}
          <div className={styles.tagEditorRow}>
            <span className={styles.tagEditorLabel}>标签：</span>
            {(detail.tags || []).map((tag: string) => (
              <span className={styles.tagChip} key={tag}>
                #{tag}
                <button
                  type="button"
                  className={styles.tagRemove}
                  aria-label={`移除标签 ${tag}`}
                  disabled={busy}
                  onClick={() =>
                    void updateMeta({
                      tags: (detail.tags || []).filter(
                        (item: string) => item !== tag,
                      ),
                    })
                  }
                >
                  ×
                </button>
              </span>
            ))}
            <form
              className={styles.tagAddForm}
              onSubmit={(e) => {
                e.preventDefault();
                const cleaned = tagInput.trim();
                if (!cleaned) return;
                const next = [...new Set([...(detail.tags || []), cleaned])];
                setTagInput("");
                void updateMeta({ tags: next });
              }}
            >
              <input
                aria-label="添加标签"
                placeholder="输入标签回车添加…"
                value={tagInput}
                onChange={(e) => setTagInput(e.target.value)}
              />
              <button type="submit" disabled={busy || !tagInput.trim()}>
                添加
              </button>
            </form>
          </div>
        </section>
      )}
      {detail && (
        <div className={styles.workshopTabs} role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "editor"}
            className={`${styles.tabButton} ${
              activeTab === "editor" ? styles.tabButtonActive : ""
            }`}
            onClick={() => setActiveTab("editor")}
          >
            SKILL.md 编辑器
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "files"}
            className={`${styles.tabButton} ${
              activeTab === "files" ? styles.tabButtonActive : ""
            }`}
            onClick={() => {
              setActiveTab("files");
              if (
                !selectedAuxPath &&
                detail.auxiliaryFiles &&
                detail.auxiliaryFiles.length > 0
              ) {
                void openAuxFile(detail.auxiliaryFiles[0].relativePath);
              }
            }}
          >
            辅助文件（{detail.auxiliaryFiles?.length || 0}）
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "backups"}
            className={`${styles.tabButton} ${
              activeTab === "backups" ? styles.tabButtonActive : ""
            }`}
            onClick={() => setActiveTab("backups")}
          >
            历史备份（{detail.backups?.length || 0}）
          </button>
        </div>
      )}
      {detail && activeTab === "editor" && (
        <label className={styles.descriptionField}>
          中文简介
          {originalDescription && !hasChinese(originalDescription) && (
            <small className={styles.sourceDescription}>
              原始英文描述：{originalDescription}
            </small>
          )}
          <textarea
            rows={3}
            disabled={busy}
            placeholder="请填写中文简介，保存后会写入 SKILL.md 的 description 字段"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>
      )}
      {detail && usagePanelOpen && (
        <aside className={styles.usagePanel} aria-label="Skill 使用目录">
          <div className={styles.usagePanelHeader}>
            <div>
              <strong>使用目录</strong>
              <span>{detail.directoryUsages?.length || 0} 个</span>
            </div>
            <button
              className={styles.usageToggle}
              onClick={() => setUsagePanelOpen(false)}
            >
              隐藏
            </button>
          </div>
          {detail.directoryUsages?.map((usage: any) => {
            const primary = usage.status === "primary";
            const instance = usage.instance;
            return (
              <div className={styles.usageItem} key={usage.directoryId}>
                <div>
                  <span
                    className={
                      primary || usage.status === "synced"
                        ? styles.primaryTag
                        : usage.status === "conflict"
                          ? styles.conflictTag
                          : styles.mirrorTag
                    }
                  >
                    {primary
                      ? "主目录"
                      : usage.status === "synced"
                        ? "同步副本"
                        : usage.status === "conflict"
                          ? "存在冲突"
                          : usage.status === "missing"
                            ? "未安装"
                            : usage.status === "unavailable"
                              ? "目录不可用"
                              : "已安装"}
                  </span>
                  <code>{usage.skillPath}</code>
                </div>
                {instance && usage.status !== "unavailable" && (
                  <div className={styles.usageActions}>
                    <button
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          await api(
                            `/skills/${skillId}/default-directory`,
                            "PUT",
                            {
                              directoryId: primary
                                ? null
                                : instance.directoryId,
                            },
                          );
                          await load();
                          setMessage(
                            primary ? "已取消默认目录" : "已设置为主目录",
                          );
                        } catch (e: any) {
                          setError(e.message);
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      {primary ? "取消主目录" : "设为主目录"}
                    </button>
                    {usage.status === "conflict" && primaryUsage && (
                      <button
                        disabled={busy}
                        onClick={() => void syncFromPrimary(usage)}
                      >
                        从主目录同步
                      </button>
                    )}
                  </div>
                )}
                {usage.status === "missing" && (
                  <button
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      setError("");
                      try {
                        await api(`/skills/${skillId}/install`, "POST", {
                          directoryId: usage.directoryId,
                        });
                        await load();
                        setMessage("已安装到该目录");
                      } catch (e: any) {
                        setError(e.message);
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    一键安装
                  </button>
                )}
              </div>
            );
          })}
          {!detail.defaultDirectoryId && (
            <small>尚未设置主目录，保存只修改当前实例，不会自动同步。</small>
          )}
        </aside>
      )}
      {detail && !usagePanelOpen && (
        <button
          className={styles.usageExpand}
          onClick={() => setUsagePanelOpen(true)}
        >
          使用目录（{detail.directoryUsages?.length || 0}）
        </button>
      )}
      {conflict && (
        <div className={styles.panel}>
          <p>磁盘文件已经改变。你当前的编辑草稿仍保留在下方。</p>
          <button
            onClick={() => {
              if (confirm("重新读取磁盘版本会丢弃当前草稿，继续？"))
                void load();
            }}
          >
            读取磁盘版本
          </button>{" "}
          <button
            onClick={() => {
              if (confirm("确定用当前草稿覆盖磁盘上的最新内容？"))
                void save(true);
            }}
          >
            确认覆盖
          </button>
        </div>
      )}
      {detail?.parseError && (
        <ErrorBox
          error={`解析异常，可在下方修复：${detail.parseError.message}`}
        />
      )}{" "}
      {detail && activeTab === "editor" && (
        <div inert={busy}>
          <Suspense fallback={<p>正在加载编辑器…</p>}>
            <Editor content={content} onChange={setContent} />
          </Suspense>
        </div>
      )}
      {detail && activeTab === "files" && (
        <section className={styles.panel}>
          <h2>辅助文件（只读浏览）</h2>
          {detail.isRootSkill ? (
            <p>根 Skill 直接位于登记目录根下，不扫描同级辅助文件。</p>
          ) : !detail.auxiliaryFiles?.length ? (
            <p>该 Skill 目录下没有 scripts/、references/ 等其他辅助文件。</p>
          ) : (
            <div className={styles.auxBrowser}>
              <div className={styles.auxList}>
                {detail.auxiliaryFiles.map((file: any) => (
                  <button
                    type="button"
                    key={file.relativePath}
                    className={`${styles.auxItem} ${
                      selectedAuxPath === file.relativePath
                        ? styles.auxItemActive
                        : ""
                    }`}
                    onClick={() => void openAuxFile(file.relativePath)}
                  >
                    <span>{file.relativePath}</span>
                    <small>
                      {file.category} · {file.size} B
                    </small>
                  </button>
                ))}
              </div>
              <div className={styles.auxViewer}>
                {auxBusy ? (
                  <p>正在读取文件…</p>
                ) : auxFileContent ? (
                  <>
                    <div className={styles.directory}>
                      <strong>{auxFileContent.relativePath}</strong>
                      <div className={styles.row}>
                        <small>{auxFileContent.size} 字节 · 只读</small>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void openInExternalEditor(
                              auxFileContent.relativePath,
                            )
                          }
                        >
                          用默认编辑器打开
                        </button>
                      </div>
                    </div>
                    {auxFileContent.content !== null ? (
                      <pre className={styles.auxCode}>
                        {auxFileContent.content}
                      </pre>
                    ) : (
                      <p>{auxFileContent.message || "无法预览该文件"}</p>
                    )}
                  </>
                ) : (
                  <p>点击左侧文件查看内容。</p>
                )}
              </div>
            </div>
          )}
        </section>
      )}
      {detail && activeTab === "backups" && (
        <section className={styles.panel}>
          <h2>历史备份（每次保存前自动留存，最多保留 10 份）</h2>
          {!detail.backups?.length ? (
            <p>暂无备份记录，保存修改后会自动生成历史快照。</p>
          ) : (
            <div className={styles.backupList}>
              {detail.backups.map((b: any) => (
                <div className={styles.directory} key={b.id}>
                  <div>
                    <strong>
                      {new Date(b.createdAt).toLocaleString("zh-CN")}
                    </strong>
                    <small>
                      {b.lineCount} 行 · {b.size} 字节 · 指纹{" "}
                      {b.fingerprint.slice(0, 8)}
                    </small>
                  </div>
                  <div className={styles.row}>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        try {
                          const entry = await api(
                            `/skills/${skillId}/backups/${b.id}`,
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
                      type="button"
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
                  备份快照：
                  {new Date(previewBackup.createdAt).toLocaleString("zh-CN")}
                </strong>
                <button type="button" onClick={() => setPreviewBackup(null)}>
                  关闭预览
                </button>
              </div>
              <pre>{previewBackup.content}</pre>
            </div>
          )}
        </section>
      )}
    </>
  );
}
function Create() {
  const navigate = useNavigate();
  const [directories, setDirectories] = useState<any[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [manual, setManual] = useState(false);
  const [content, setContent] = useState("");
  const [contentEdited, setContentEdited] = useState(false);
  const [form, setForm] = useState({
    targetDirectoryIds: [] as string[],
    directoryName: "",
    name: "",
    description: "",
    whenToUse: "",
    instructions: "",
  });
  useEffect(() => {
    api("/directories")
      .then((d) => {
        const available = d.filter((item: any) => item.available);
        setDirectories(available);
        setForm((f) => ({
          ...f,
          targetDirectoryIds: available[0] ? [available[0].directoryId] : [],
        }));
      })
      .catch((e) => setError(e.message));
  }, []);
  const preview = `---\n${YAML.stringify({ name: form.name, description: form.description })}---\n\n## When to use\n\n${form.whenToUse}\n\n## Instructions\n\n${form.instructions}\n`;
  useEffect(() => {
    if (!contentEdited) setContent(preview);
  }, [preview, contentEdited]);
  return (
    <>
      <Link to="/">← 返回列表</Link>
      <div className={styles.heading}>
        <div>
          <p className={styles.eyebrow}>建立新的能力</p>
          <h1>新建 Skill</h1>
          <p>填写内容，生成标准的 SKILL.md 文件。</p>
        </div>
      </div>
      <ErrorBox error={error} />
      {!directories.length && <p>暂无可用目录，请先返回列表登记目录。</p>}
      <div className={styles.columns}>
        <form
          className={styles.panel}
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            try {
              const value = await api("/skills", "POST", { ...form, content });
              navigate(`/skills/${value.skillId}`);
            } catch (e: any) {
              setError(e.message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <label>
            目标目录
            <select
              multiple
              size={Math.min(Math.max(directories.length, 2), 5)}
              required
              value={form.targetDirectoryIds}
              onChange={(e) =>
                setForm({
                  ...form,
                  targetDirectoryIds: Array.from(
                    e.target.selectedOptions,
                    (option) => option.value,
                  ),
                })
              }
            >
              {directories.map((d) => (
                <option key={d.directoryId} value={d.directoryId}>
                  {d.path}
                </option>
              ))}
            </select>
          </label>
          <label>
            名称
            <input
              value={form.name}
              onChange={(e) =>
                setForm({
                  ...form,
                  name: e.target.value,
                  directoryName: manual
                    ? form.directoryName
                    : e.target.value
                        .toLowerCase()
                        .replace(/[^a-z0-9]+/g, "-")
                        .replace(/^-|-$/g, ""),
                })
              }
            />
          </label>
          <label>
            目录名
            <input
              required
              pattern="[a-z0-9]+(-[a-z0-9]+)*"
              title="只允许小写字母、数字和连字符"
              value={form.directoryName}
              onChange={(e) => {
                setManual(true);
                setForm({ ...form, directoryName: e.target.value });
              }}
            />
            <small>小写字母、数字和连字符，例如 my-skill</small>
          </label>
          {(["description", "whenToUse", "instructions"] as const).map(
            (field, i) => (
              <label key={field}>
                {["描述", "适用场景", "指令"][i]}
                <textarea
                  rows={i === 2 ? 6 : 3}
                  value={form[field]}
                  onChange={(e) =>
                    setForm({ ...form, [field]: e.target.value })
                  }
                />
              </label>
            ),
          )}
          <div className={styles.row}>
            <button
              type="button"
              onClick={() => {
                setForm({
                  ...form,
                  name: "",
                  description: "",
                  whenToUse: "",
                  instructions: "",
                });
                setContentEdited(false);
              }}
            >
              空白模板
            </button>
            <button
              className={styles.primary}
              disabled={!directories.length || busy}
            >
              {busy ? "创建中…" : "创建 Skill"}
            </button>
          </div>
        </form>
        <div className={styles.panel}>
          <h2>文件预览</h2>
          <p>可直接编辑下方内容，提交时将按当前内容写入所选目录。</p>
          <Suspense fallback={<p>正在加载编辑器…</p>}>
            <Editor
              content={content || preview}
              onChange={(value) => {
                setContentEdited(true);
                setContent(value);
              }}
            />
          </Suspense>
        </div>
      </div>
    </>
  );
}
createRoot(document.getElementById("root")!).render(
  <BrowserRouter>
    <main className={styles.main}>
      <Routes>
        <Route path="/" element={<List />} />
        <Route path="/hooks" element={<HooksPage />} />
        <Route path="/rules" element={<RulesPage />} />
        <Route path="/operations" element={<Operations />} />
        <Route path="/skills/:skillId" element={<Detail />} />
        <Route path="/create" element={<Create />} />
        <Route path="*" element={<Link to="/">页面不存在，返回列表</Link>} />
      </Routes>
      <footer>
        本地 Agent 行为资产工作台 · Skills / Hooks / Rules · 不碰 API
        Key，内容存储在你的电脑中
      </footer>
    </main>
  </BrowserRouter>,
);

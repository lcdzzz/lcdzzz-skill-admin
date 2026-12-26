import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../server/app.js";
import { Manager } from "../server/service.js";
import { Repository } from "../server/storage.js";

describe("Rules 规则资产管理 API", () => {
  let temporary: string;
  let app: ReturnType<typeof createApp>;

  const get = (url: string) =>
    request(app).get(`/api${url}`).set("Host", "127.0.0.1");
  const post = (url: string, body: any) =>
    request(app)
      .post(`/api${url}`)
      .set("Host", "127.0.0.1")
      .set("Origin", "http://127.0.0.1")
      .send(body);
  const put = (url: string, body: any) =>
    request(app)
      .put(`/api${url}`)
      .set("Host", "127.0.0.1")
      .set("Origin", "http://127.0.0.1")
      .send(body);
  const del = (url: string) =>
    request(app)
      .delete(`/api${url}`)
      .set("Host", "127.0.0.1")
      .set("Origin", "http://127.0.0.1");

  beforeEach(async () => {
    temporary = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "rules-manager-")),
    );
    const repo = new Repository(path.join(temporary, ".skill-manager"));
    const manager = new Manager(repo);
    app = createApp(manager);
  });

  afterEach(async () => {
    await fs.rm(temporary, { recursive: true, force: true });
  });

  it("一键扫描项目目录发现多 Agent 规则文件，并支持登记、编辑、冲突保护、自动备份恢复与安全移除", async () => {
    const projectDir = path.join(temporary, "demo-repo");
    await fs.mkdir(path.join(projectDir, ".cursor/rules"), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, "CLAUDE.md"),
      "# Claude Rules\n使用 TypeScript 严格模式。\n",
    );
    await fs.writeFile(
      path.join(projectDir, "AGENTS.md"),
      "# Codex Rules\n提交前必须跑 vitest。\n",
    );
    await fs.writeFile(
      path.join(projectDir, ".cursor/rules/style.mdc"),
      "---\ndescription: style\n---\n保持组件精简。\n",
    );

    const scanned = await post("/rules/scan-project", {
      projectPath: projectDir,
    });
    expect(scanned.status).toBe(200);
    expect(scanned.body.data.candidates).toHaveLength(3);
    expect(
      scanned.body.data.candidates.map((c: any) => c.relativePath),
    ).toEqual(["CLAUDE.md", "AGENTS.md", ".cursor/rules/style.mdc"]);

    // 登记 CLAUDE.md
    const claudeCandidate = scanned.body.data.candidates[0];
    const reg = await post("/rules", {
      agent: claudeCandidate.agent,
      path: claudeCandidate.path,
      label: claudeCandidate.label,
      scope: "project",
    });
    expect(reg.status).toBe(200);
    const ruleId = reg.body.data.id;
    expect(reg.body.data.estimatedTokens).toBeGreaterThan(0);

    // 详情读取与保存
    const detail = (await get(`/rules/${ruleId}`)).body.data;
    expect(detail.content).toContain("严格模式");

    const saved = await put(`/rules/${ruleId}`, {
      content: "# Claude Rules\n新版规范内容。\n",
      expectedFingerprint: detail.fingerprint,
    });
    expect(saved.status).toBe(200);
    expect(saved.body.data.backups).toHaveLength(1);

    // 外部修改触发 409 冲突拦截
    await fs.writeFile(path.join(projectDir, "CLAUDE.md"), "外部修改内容");
    const conflict = await put(`/rules/${ruleId}`, {
      content: "旧草稿",
      expectedFingerprint: saved.body.data.fingerprint,
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe("CONFLICT");

    // 强制恢复到备份版本
    const latestDetail = (await get(`/rules/${ruleId}`)).body.data;
    const backupId = latestDetail.backups[0].id;
    const restored = await post(
      `/rules/${ruleId}/backups/${backupId}/restore`,
      {
        expectedFingerprint: latestDetail.fingerprint,
      },
    );
    expect(restored.status).toBe(200);
    expect(restored.body.data.content).toContain("严格模式");

    // 移除登记但保留磁盘原文件
    const removed = await del(`/rules/${ruleId}`);
    expect(removed.status).toBe(200);
    expect(
      await fs.readFile(path.join(projectDir, "CLAUDE.md"), "utf8"),
    ).toContain("严格模式");
  });

  it("拒绝非法规则文件路径（非白名单后缀、相对路径、符号链接）", async () => {
    const rel = await post("/rules", {
      agent: "claude",
      path: "CLAUDE.md",
    });
    expect(rel.status).toBe(400);

    const secret = await post("/rules", {
      agent: "custom",
      path: path.join(temporary, ".env"),
    });
    expect(secret.status).toBe(400);
    expect(secret.body.error.code).toBe("PATH_NOT_ALLOWED");

    const realMd = path.join(temporary, "real.md");
    const linkMd = path.join(temporary, "link.md");
    await fs.writeFile(realMd, "# real");
    await fs.symlink(realMd, linkMd);
    const sym = await post("/rules", {
      agent: "custom",
      path: linkMd,
    });
    expect(sym.status).toBe(400);
    expect(sym.body.error.code).toBe("PATH_NOT_ALLOWED");
  });

  it("一键用系统默认编辑器打开：覆盖 Skill（主文件与辅助文件）、Hooks 与 Rules，并拦截越界与未创建文件", async () => {
    const openedPaths: string[] = [];
    const repo = new Repository(path.join(temporary, ".skill-manager-open"));
    const manager = new Manager(repo);
    const openApp = createApp(manager, undefined, {
      openFile: async (filePath) => {
        openedPaths.push(filePath);
      },
    });
    const postOpen = (url: string, body: any = {}) =>
      request(openApp)
        .post(`/api${url}`)
        .set("Host", "127.0.0.1")
        .set("Origin", "http://127.0.0.1")
        .send(body);

    // 1. Skill 主文件与辅助文件
    const skillRoot = path.join(temporary, "skills-open");
    await fs.mkdir(path.join(skillRoot, "demo-skill/scripts"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(skillRoot, "demo-skill/SKILL.md"),
      "---\nname: demo-skill\ndescription: test\n---\nbody\n",
    );
    await fs.writeFile(
      path.join(skillRoot, "demo-skill/scripts/run.sh"),
      "echo hi\n",
    );
    await manager.register(skillRoot);
    const listed = await request(openApp)
      .get("/api/skills")
      .set("Host", "127.0.0.1");
    const skillId = listed.body.data.skills[0].skillId;

    const openMain = await postOpen(`/skills/${skillId}/open`, {});
    expect(openMain.status).toBe(200);
    expect(openMain.body.data.opened).toBe(true);

    const openAux = await postOpen(`/skills/${skillId}/open`, {
      relativePath: "scripts/run.sh",
    });
    expect(openAux.status).toBe(200);

    const openEscape = await postOpen(`/skills/${skillId}/open`, {
      relativePath: "../../etc/passwd",
    });
    expect(openEscape.status).toBe(400);
    expect(openEscape.body.error.code).toBe("PATH_NOT_ALLOWED");

    // 2. Hook 配置文件
    const hookFile = path.join(temporary, "claude-open-settings.json");
    await fs.writeFile(hookFile, JSON.stringify({ hooks: {} }));
    const regHook = await postOpen("/hooks/sources", {
      agent: "claude",
      path: hookFile,
    });
    const openHook = await postOpen(
      `/hooks/sources/${regHook.body.data.id}/open`,
      {},
    );
    expect(openHook.status).toBe(200);

    // 3. Rules 文件（先未创建 404，创建后 200）
    const ruleFile = path.join(temporary, "CLAUDE.md");
    const regRule = await postOpen("/rules", {
      agent: "claude",
      path: ruleFile,
    });
    const openMissingRule = await postOpen(
      `/rules/${regRule.body.data.id}/open`,
      {},
    );
    expect(openMissingRule.status).toBe(404);

    await fs.writeFile(ruleFile, "# Rules\n");
    const openRule = await postOpen(`/rules/${regRule.body.data.id}/open`, {});
    expect(openRule.status).toBe(200);

    expect(openedPaths).toHaveLength(4);
    expect(openedPaths[0].endsWith("SKILL.md")).toBe(true);
    expect(openedPaths[1].endsWith("run.sh")).toBe(true);
    expect(openedPaths[2]).toBe(hookFile);
    expect(openedPaths[3]).toBe(ruleFile);
  });
});

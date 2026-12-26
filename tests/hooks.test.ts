import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import request from "supertest";
import { Manager } from "../server/service";
import { Repository } from "../server/storage";
import { createApp } from "../server/app";

let temporary: string;
let manager: Manager;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  temporary = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "skill-manager-hooks-test-")),
  );
  manager = new Manager(new Repository(path.join(temporary, ".skill-manager")));
  app = createApp(manager);
});

afterEach(async () => {
  await fs.rm(temporary, { recursive: true, force: true });
});

const get = (url: string) =>
  request(app).get(`/api${url}`).set("Host", "127.0.0.1");
const post = (url: string, body: object) =>
  request(app).post(`/api${url}`).set("Host", "127.0.0.1").send(body);
const put = (url: string, body: object) =>
  request(app).put(`/api${url}`).set("Host", "127.0.0.1").send(body);
const del = (url: string) =>
  request(app).delete(`/api${url}`).set("Host", "127.0.0.1");

describe("Hook 管理闭环（Antigravity + Codex）", () => {
  it("Antigravity：登记未创建文件 -> 新建 -> 编辑 -> 禁用/启用 -> 删除", async () => {
    const agPath = path.join(temporary, "ag", "hooks.json");

    // 登记尚不存在的 hooks.json
    const reg = await post("/hooks/sources", {
      agent: "antigravity",
      path: agPath,
      label: "AG 测试",
    });
    expect(reg.status).toBe(200);
    expect(reg.body.data.exists).toBe(false);
    expect(reg.body.data.available).toBe(true);
    const sourceId = reg.body.data.id;

    // 新建第一条 Hook，自动创建目录和 hooks.json
    const created = await post("/hooks", {
      sourceId,
      name: "host-connector-guard",
      event: "PreToolUse",
      matcher: "run_command|write_file",
      command: "python3 /tmp/host_guard.py",
      timeout: 5,
      enabled: true,
    });
    expect(created.status).toBe(200);

    const diskAfterCreate = JSON.parse(await fs.readFile(agPath, "utf8"));
    expect(diskAfterCreate["host-connector-guard"].PreToolUse[0]).toMatchObject(
      {
        matcher: "run_command|write_file",
        hooks: [
          {
            type: "command",
            command: "python3 /tmp/host_guard.py",
            timeout: 5,
          },
        ],
      },
    );

    // 列表读取
    const list1 = await get("/hooks?agent=antigravity");
    expect(list1.status).toBe(200);
    expect(list1.body.data.hooks).toHaveLength(1);
    const rule = list1.body.data.hooks[0];
    expect(rule.enabled).toBe(true);
    expect(rule.name).toBe("host-connector-guard");

    // 禁用：原生写入 enabled: false
    const disabled = await post("/hooks/rule/toggle", {
      sourceId,
      localId: rule.localId,
      enabled: false,
      expectedFingerprint: rule.sourceFingerprint,
    });
    expect(disabled.status).toBe(200);
    const diskAfterDisable = JSON.parse(await fs.readFile(agPath, "utf8"));
    expect(diskAfterDisable["host-connector-guard"].enabled).toBe(false);

    // 编辑改名并重新启用
    const updated = await put("/hooks/rule", {
      sourceId,
      localId: rule.localId,
      name: "host-guard-v2",
      event: "PreToolUse",
      matcher: "run_command",
      command: "python3 /tmp/host_guard_v2.py",
      timeout: 8,
      enabled: true,
      expectedFingerprint: disabled.body.data.fingerprint,
    });
    expect(updated.status).toBe(200);
    const diskAfterUpdate = JSON.parse(await fs.readFile(agPath, "utf8"));
    expect(diskAfterUpdate["host-connector-guard"]).toBeUndefined();
    expect(diskAfterUpdate["host-guard-v2"].enabled).toBeUndefined();
    expect(
      diskAfterUpdate["host-guard-v2"].PreToolUse[0].hooks[0].command,
    ).toBe("python3 /tmp/host_guard_v2.py");

    // 删除
    const deleted = await post("/hooks/rule/delete", {
      sourceId,
      localId: updated.body.data.localId,
      expectedFingerprint: updated.body.data.fingerprint,
    });
    expect(deleted.status).toBe(200);
    const listFinal = await get("/hooks");
    expect(listFinal.body.data.hooks).toHaveLength(0);
  });

  it("Codex：解析已有 hooks.json，禁用时移出文件并暂存，启用时无损恢复（含 extraHandlers）", async () => {
    const codexPath = path.join(temporary, ".codex", "hooks.json");
    await fs.mkdir(path.dirname(codexPath), { recursive: true });
    await fs.writeFile(
      codexPath,
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: "^Bash$",
                hooks: [
                  {
                    type: "command",
                    command: "python3 ~/.codex/hooks/check.py",
                    timeout: 10,
                  },
                  {
                    type: "command",
                    command: "echo audit",
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
    );

    const reg = await post("/hooks/sources", {
      agent: "codex",
      path: codexPath,
      label: "Codex 项目级",
    });
    expect(reg.status).toBe(200);
    const sourceId = reg.body.data.id;

    const list1 = await get("/hooks?agent=codex");
    expect(list1.body.data.hooks).toHaveLength(1);
    const rule = list1.body.data.hooks[0];
    expect(rule.extraHandlerCount).toBe(1);
    expect(rule.enabled).toBe(true);

    // 禁用：从 hooks.json 移除，管理台列表仍可见（已暂存）
    const toggledOff = await post("/hooks/rule/toggle", {
      sourceId,
      localId: rule.localId,
      enabled: false,
      expectedFingerprint: rule.sourceFingerprint,
    });
    expect(toggledOff.status).toBe(200);
    const diskOff = JSON.parse(await fs.readFile(codexPath, "utf8"));
    expect(diskOff.hooks.PreToolUse).toBeUndefined();

    const listOff = await get("/hooks?agent=codex");
    expect(listOff.body.data.hooks).toHaveLength(1);
    expect(listOff.body.data.hooks[0].enabled).toBe(false);
    expect(listOff.body.data.hooks[0].stashedDisabled).toBe(true);

    // 重新启用：写回 hooks.json 且保留 extraHandlers
    const toggledOn = await post("/hooks/rule/toggle", {
      sourceId,
      localId: listOff.body.data.hooks[0].localId,
      enabled: true,
      expectedFingerprint: toggledOff.body.data.fingerprint,
    });
    expect(toggledOn.status).toBe(200);
    const diskOn = JSON.parse(await fs.readFile(codexPath, "utf8"));
    expect(diskOn.hooks.PreToolUse).toHaveLength(1);
    expect(diskOn.hooks.PreToolUse[0].matcher).toBe("^Bash$");
    expect(diskOn.hooks.PreToolUse[0].hooks).toHaveLength(2);
    expect(diskOn.hooks.PreToolUse[0].hooks[1].command).toBe("echo audit");
  });

  it("文件指纹冲突返回 409，损坏 JSON 异常隔离，移除配置源不删除磁盘文件", async () => {
    const agPath = path.join(temporary, "ag-ok.json");
    const brokenPath = path.join(temporary, "codex-broken.json");
    await fs.writeFile(
      agPath,
      JSON.stringify({
        guard: {
          PreToolUse: [
            {
              matcher: "run_command",
              hooks: [{ type: "command", command: "echo ok" }],
            },
          ],
        },
      }),
    );
    await fs.writeFile(brokenPath, "{ invalid json");

    const regOk = await post("/hooks/sources", {
      agent: "antigravity",
      path: agPath,
    });
    const regBroken = await post("/hooks/sources", {
      agent: "codex",
      path: brokenPath,
    });
    expect(regOk.status).toBe(200);
    expect(regBroken.status).toBe(200);
    expect(regBroken.body.data.available).toBe(false);

    // 异常隔离：正常源照常返回，损坏源进 errors
    const listed = await get("/hooks");
    expect(listed.status).toBe(200);
    expect(listed.body.data.hooks).toHaveLength(1);
    expect(listed.body.data.errors).toHaveLength(1);

    // 外部修改文件后，旧指纹写入被 409 拦截
    const rule = listed.body.data.hooks[0];
    await fs.writeFile(agPath, JSON.stringify({ other: {} }));
    const conflict = await post("/hooks/rule/toggle", {
      sourceId: rule.sourceId,
      localId: rule.localId,
      enabled: false,
      expectedFingerprint: rule.sourceFingerprint,
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe("FILE_CONFLICT");

    // 移除配置源登记，磁盘文件必须保留
    const removed = await del(`/hooks/sources/${regOk.body.data.id}`);
    expect(removed.status).toBe(200);
    const stillExists = await fs.stat(agPath).then(
      () => true,
      () => false,
    );
    expect(stillExists).toBe(true);
  });

  it("拒绝非法路径（相对路径、非 .json、符号链接）", async () => {
    const rel = await post("/hooks/sources", {
      agent: "codex",
      path: "relative/hooks.json",
    });
    expect(rel.status).toBe(400);

    const nonJson = await post("/hooks/sources", {
      agent: "codex",
      path: path.join(temporary, "hooks.txt"),
    });
    expect(nonJson.status).toBe(400);

    const realFile = path.join(temporary, "real.json");
    const linkFile = path.join(temporary, "link.json");
    await fs.writeFile(realFile, "{}");
    await fs.symlink(realFile, linkFile);
    const sym = await post("/hooks/sources", {
      agent: "antigravity",
      path: linkFile,
    });
    expect(sym.status).toBe(400);
    expect(sym.body.error.code).toBe("PATH_NOT_ALLOWED");
  });

  it("Claude Code 与 Gemini CLI 适配器：保留 settings.json 其他配置字段并支持暂存启停", async () => {
    const claudeSettings = path.join(temporary, "claude-settings.json");
    const geminiSettings = path.join(temporary, "gemini-settings.json");
    await fs.writeFile(
      claudeSettings,
      JSON.stringify(
        {
          model: "claude-sonnet-4",
          permissions: { allow: ["Bash(git status)"] },
          hooks: {},
        },
        null,
        2,
      ),
    );
    await fs.writeFile(
      geminiSettings,
      JSON.stringify({ theme: "Default", selectedAuthType: "oauth" }, null, 2),
    );

    const regClaude = await post("/hooks/sources", {
      agent: "claude",
      path: claudeSettings,
      label: "Claude 全局",
    });
    expect(regClaude.status).toBe(200);
    const claudeSourceId = regClaude.body.data.id;

    const createdClaude = await post("/hooks", {
      sourceId: claudeSourceId,
      event: "PreToolUse",
      matcher: "Bash|Write",
      command: "python3 check.py",
      timeout: 10,
      expectedFingerprint: regClaude.body.data.fingerprint,
    });
    expect(createdClaude.status).toBe(200);

    const claudeDisk = JSON.parse(await fs.readFile(claudeSettings, "utf8"));
    expect(claudeDisk.model).toBe("claude-sonnet-4");
    expect(claudeDisk.permissions).toEqual({ allow: ["Bash(git status)"] });
    expect(claudeDisk.hooks.PreToolUse).toHaveLength(1);
    expect(claudeDisk.hooks.PreToolUse[0].matcher).toBe("Bash|Write");

    // 禁用再启用 Claude Hook，保留其他字段
    const claudeRule = (await get("/hooks?agent=claude")).body.data.hooks[0];
    const disabled = await post("/hooks/rule/toggle", {
      sourceId: claudeSourceId,
      localId: claudeRule.localId,
      enabled: false,
      expectedFingerprint: claudeRule.sourceFingerprint,
    });
    expect(disabled.status).toBe(200);
    const claudeDisabledDisk = JSON.parse(
      await fs.readFile(claudeSettings, "utf8"),
    );
    expect(claudeDisabledDisk.model).toBe("claude-sonnet-4");
    expect(claudeDisabledDisk.hooks.PreToolUse).toBeUndefined();

    const stashedRule = (await get("/hooks?agent=claude")).body.data.hooks[0];
    expect(stashedRule.stashedDisabled).toBe(true);
    const reEnabled = await post("/hooks/rule/toggle", {
      sourceId: claudeSourceId,
      localId: stashedRule.localId,
      enabled: true,
      expectedFingerprint: disabled.body.data.fingerprint,
    });
    expect(reEnabled.status).toBe(200);
    const claudeRestoredDisk = JSON.parse(
      await fs.readFile(claudeSettings, "utf8"),
    );
    expect(claudeRestoredDisk.hooks.PreToolUse).toHaveLength(1);

    // Gemini CLI 新增 Hook 且保留 theme 字段
    const regGemini = await post("/hooks/sources", {
      agent: "gemini",
      path: geminiSettings,
      label: "Gemini 全局",
    });
    expect(regGemini.status).toBe(200);
    const createdGemini = await post("/hooks", {
      sourceId: regGemini.body.data.id,
      event: "BeforeTool",
      matcher: "run_shell_command",
      command: "echo gemini-guard",
      expectedFingerprint: regGemini.body.data.fingerprint,
    });
    expect(createdGemini.status).toBe(200);
    const geminiDisk = JSON.parse(await fs.readFile(geminiSettings, "utf8"));
    expect(geminiDisk.theme).toBe("Default");
    expect(geminiDisk.hooks.BeforeTool).toHaveLength(1);
  });
});

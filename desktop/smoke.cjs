// Opt-in acceptance harness for the same window shipped in the portable EXE.
const fs = require("node:fs/promises");
const path = require("node:path");
const assert = require("node:assert/strict");
const { clipboard, ClipboardItem } = require("electron");

async function until(check, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out: ${label}`);
}
exports.runSmoke = async function (window, root) {
  if (process.env.SKILL_MANAGER_SMOKE_CONTROLLED === "1") {
    await until(
      () =>
        fs.access(path.join(root, "smoke-continue")).then(
          () => true,
          () => false,
        ),
      "controller",
      120000,
    );
  }
  const execute = (code) =>
    window.webContents.executeJavaScript(code).catch((error) => {
      throw new Error(`${error.message} Source: ${code.slice(0, 250)}`);
    });
  const button = async (text) => {
    await until(
      () =>
        execute(
          `[...document.querySelectorAll('button')].some(el => el.textContent.trim().startsWith(${JSON.stringify(text)}) && !el.disabled)`,
        ),
      `button: ${text}`,
    );
    await execute(
      `[...document.querySelectorAll('button')].find(el => el.textContent.trim().startsWith(${JSON.stringify(text)})).click()`,
    );
  };
  await until(
    () =>
      execute("document.querySelector('h1')?.textContent.includes('Skill')"),
    "main UI",
  );
  assert.equal(await execute("typeof window.require"), "undefined");
  const legacy = await execute(
    "fetch('/api/directories').then(r => r.json()).then(r => r.data)",
  );
  assert.equal(legacy.length, 1, "v0.0.6 directory should be retained");

  // Native copy/paste commands must operate on the React input.
  const originalClipboard = await Promise.all(
    (await clipboard.read())
      .filter((item) => item.types.length > 0)
      .map(
        async (item) =>
          new ClipboardItem(
            Object.fromEntries(
              await Promise.all(
                item.types.map(async (type) => [
                  type,
                  await item.getType(type),
                ]),
              ),
            ),
          ),
      ),
  );
  try {
    // Verify a native clipboard round trip with a per-run value. Reading
    // through the main process is not part of the user's copy/paste path.
    const sample = "复制 smoke " + require("node:crypto").randomUUID();
    const setSearch = (value) =>
      execute(`(() => {
      const input = document.querySelector('[aria-label="搜索 Skill"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      input.select();
      return input.value.slice(input.selectionStart, input.selectionEnd);
    })()`);
    window.focus();
    window.webContents.focus();
    await new Promise(r=>setTimeout(r,1200));
    const log = (data) => fs.appendFile(path.join(root, "desktop-smoke.jsonl"), JSON.stringify(data)+"\n");
    await execute(`window.trace=[]; for(const e of ['copy','paste','input'])document.addEventListener(e,()=>window.trace.push(e));true`);
    await clipboard.writeText(sample);
    await log({nativeWriteRead:(await clipboard.readText())===sample});
    await clipboard.writeText("control");
    let ok=false;
    for(const mode of ["native","renderer","key"]) {
      await clipboard.writeText("control");
      assert.equal(await setSearch(sample), sample);
      await new Promise(r=>setTimeout(r,300));
      await log({focus:await execute("document.hasFocus()"),selected:await execute("window.getSelection().toString().length"),visible:window.isVisible(),minimized:window.isMinimized()});
      const key=(keyCode)=>{for(const type of ["keyDown","keyUp"])window.webContents.sendInputEvent({type,keyCode,modifiers:["control"]});};
      if(mode==="native")window.webContents.copy();
      if(mode==="renderer")await window.webContents.executeJavaScript("document.execCommand('copy')",true);
      if(mode==="key")key("C");
      await new Promise(r=>setTimeout(r,500));
      const text=await clipboard.readText();
      await log({mode,length:text.length,match:text===sample,control:text==="control",selection:await execute("window.getSelection().toString().length")});
      assert.equal(await setSearch(""), "");
      window.webContents.paste();
      await new Promise(r=>setTimeout(r,500));
      const value=await execute(`document.querySelector('[aria-label="搜索 Skill"]').value`);
      if(value===sample && text===sample)ok=true;
      await log({paste:value===sample,length:value.length,events:await execute("window.trace")});
    }
    assert(ok);
  } finally {
    if (originalClipboard.length) await clipboard.write(originalClipboard);
    else clipboard.clear();
  }
  await execute(`(() => {
    const input = document.querySelector('[aria-label="搜索 Skill"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const skills = path.join(root, "新 skills");
  await fs.mkdir(path.join(skills, "desktop-smoke"), { recursive: true });
  const skillFile = path.join(skills, "desktop-smoke/SKILL.md");
  await fs.writeFile(
    skillFile,
    "---\nname: desktop-smoke\ndescription: 桌面测试\n---\n\nOriginal\n",
  );
  await execute(`(() => {
    const input = document.querySelector('[aria-label="Skill 根目录"]');
    input.closest('details').open = true;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(skills)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await button("登记目录");
  await until(
    () =>
      execute(
        "fetch('/api/directories').then(r=>r.json()).then(r=>r.data.length === 2)",
      ),
    "directory registration",
  );
  await until(
    () =>
      execute(
        "[...document.querySelectorAll('a')].some(a => a.textContent.includes('desktop-smoke'))",
      ),
    "skill list",
  );
  await execute(
    "[...document.querySelectorAll('a')].find(a => a.textContent.includes('desktop-smoke')).click()",
  );
  await until(
    () => execute("!!document.querySelector('.w-md-editor-text-input')"),
    "Markdown editor",
  );
  await execute(`(() => {
    const input = document.querySelector('.w-md-editor-text-input');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, input.value + '\\nEdited in desktop\\n');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await button("保存修改");
  await until(
    async () =>
      (await fs.readFile(skillFile, "utf8")).includes("Edited in desktop"),
    "save Skill",
  );

  // Return to the list and use the actual export buttons and Blob download.
  await window.loadURL(new URL("/", window.webContents.getURL()).href);
  await until(
    () => execute("!!document.querySelector('input[type=checkbox]')"),
    "selection",
  );
  await execute("document.querySelector('input[type=checkbox]').click()");
  await button("导出分享包");
  await button("预览文件清单");
  await until(
    () =>
      execute(
        "[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '下载 ZIP')",
      ),
    "export preview",
  );
  const target = path.join(root, "skills-share.zip");
  const download = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(Error("ZIP download timed out")),
      20000,
    );
    window.webContents.session.once("will-download", (_event, item) => {
      item.setSavePath(target);
      item.once("done", (_event, state) => {
        clearTimeout(timer);
        state === "completed"
          ? resolve()
          : reject(Error(`ZIP download ${state}`));
      });
    });
  });
  await button("下载 ZIP");
  await download;
  const bytes = await fs.readFile(target);
  assert.equal(bytes.subarray(0, 2).toString(), "PK");
  const { unzipSync, strFromU8 } = require("fflate");
  const entries = unzipSync(bytes);
  assert.equal(
    strFromU8(entries["skills/desktop-smoke/SKILL.md"]),
    await fs.readFile(skillFile, "utf8"),
  );
  assert(!Object.keys(entries).some((name) => name.includes(".skill-manager")));

  // Use the saved ZIP through the actual file input and import panel.
  await button("导入分享包");
  await until(
    () =>
      execute(
        "!!document.querySelector('section[aria-label=\"导入分享包\"] input[type=file]')",
      ),
    "import file input",
  );
  window.webContents.debugger.attach("1.3");
  try {
    const { root: documentRoot } =
      await window.webContents.debugger.sendCommand("DOM.getDocument");
    const { nodeId } = await window.webContents.debugger.sendCommand(
      "DOM.querySelector",
      {
        nodeId: documentRoot.nodeId,
        selector: 'section[aria-label="导入分享包"] input[type=file]',
      },
    );
    await window.webContents.debugger.sendCommand("DOM.setFileInputFiles", {
      nodeId,
      files: [target],
    });
  } finally {
    window.webContents.debugger.detach();
  }
  await button("预览导入");
  await until(
    () =>
      execute(
        "!!document.querySelector('[aria-label=\"desktop-smoke 的导入方式\"]')",
      ),
    "import preview",
  );
  const imported = path.join(root, "legacy-skills/desktop-smoke/SKILL.md");
  await assert.rejects(
    fs.access(imported),
    "Preview must not write Skill files",
  );
  await button("开始导入");
  await until(
    async () =>
      fs.readFile(imported, "utf8").then(
        (content) =>
          content === strFromU8(entries["skills/desktop-smoke/SKILL.md"]),
        () => false,
      ),
    "imported Skill content",
  );
  await until(
    () =>
      execute(
        "document.querySelector('section[aria-label=\"导入分享包\"] [role=status]')?.textContent.includes('成功')",
      ),
    "import result",
  );

  // Conflict defaults to skip; explicit overwrite keeps target-only files.
  const localFile = path.join(path.dirname(imported), "local-only.txt");
  await fs.writeFile(localFile, "keep local file");
  await fs.writeFile(imported, "local edit");
  await button("预览导入");
  await until(
    () =>
      execute(
        "document.querySelector('[aria-label=\"desktop-smoke 的导入方式\"]')?.value === 'skip'",
      ),
    "default conflict decision",
  );
  assert.equal(await fs.readFile(imported, "utf8"), "local edit");
  assert(
    await execute(
      "[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '开始导入').disabled",
    ),
  );
  await execute(`(() => {
    const select = document.querySelector('[aria-label="desktop-smoke 的导入方式"]');
    select.value = 'overwrite'; select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await button("开始导入");
  await until(
    async () =>
      (await fs.readFile(imported, "utf8")) ===
      strFromU8(entries["skills/desktop-smoke/SKILL.md"]),
    "overwrite Skill",
  );
  assert.equal(await fs.readFile(localFile, "utf8"), "keep local file");
  await until(
    () =>
      execute(
        "document.querySelector('section[aria-label=\"导入分享包\"] [role=status]')?.textContent.includes('成功')",
      ),
    "overwrite result",
  );
  const operations = await execute(
    "fetch('/api/operations').then(r => r.json()).then(r => r.data.operations)",
  );
  assert(
    operations.some(
      (operation) =>
        operation.operation === "import" && operation.status === "success",
    ),
  );
  await fs.writeFile(
    path.join(root, "desktop-import.png"),
    (await window.webContents.capturePage()).toPNG(),
  );
};

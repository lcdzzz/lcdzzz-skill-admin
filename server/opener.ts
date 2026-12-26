import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { promisify } from "node:util";
import { Failure } from "./storage.js";

const execFileAsync = promisify(execFile);

export type SystemFileOpener = (filePath: string) => Promise<void>;

export async function openInSystemEditor(filePath: string): Promise<void> {
  const stat = await fs.lstat(filePath).catch((e: any) => {
    if (e.code === "ENOENT") {
      throw new Failure(
        "FILE_NOT_FOUND",
        "文件尚未创建，请先保存后再使用外部编辑器打开",
        404,
      );
    }
    throw e;
  });
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Failure(
      "PATH_NOT_ALLOWED",
      "仅允许打开普通文件，不支持目录或符号链接",
    );
  }
  const realPath = await fs.realpath(filePath);
  try {
    if (process.platform === "darwin") {
      await execFileAsync("open", [realPath], { timeout: 10000 });
    } else if (process.platform === "win32") {
      await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Start-Process -LiteralPath $args[0]",
          realPath,
        ],
        { timeout: 10000 },
      );
    } else {
      await execFileAsync("xdg-open", [realPath], { timeout: 10000 });
    }
  } catch (error: any) {
    throw new Failure(
      "OPEN_FAILED",
      `无法调用系统默认编辑器打开文件：${error.message || "未知错误"}`,
      500,
    );
  }
}

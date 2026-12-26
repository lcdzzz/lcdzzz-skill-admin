import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { createApp } from "./app.js";
import { Manager } from "./service.js";
import { Repository } from "./storage.js";
const currentDir = path.dirname(fileURLToPath(import.meta.url));
const inferredRoot =
  path.basename(currentDir) === "server" &&
  path.basename(path.dirname(currentDir)) === "build"
    ? path.resolve(currentDir, "../..")
    : path.resolve(currentDir, "..");
const root = process.env.SKILL_MANAGER_ROOT
  ? path.resolve(process.env.SKILL_MANAGER_ROOT)
  : inferredRoot;
const app = createApp(
  new Manager(
    new Repository(
      process.env.SKILL_MANAGER_DATA_DIR
        ? path.resolve(process.env.SKILL_MANAGER_DATA_DIR)
        : path.join(root, ".skill-manager"),
    ),
  ),
  {
    root,
    instance: process.env.SKILL_ADMIN_INSTANCE || null,
  },
);
if (process.env.NODE_ENV === "production") {
  app.use(express.static(path.join(root, "dist")));
  app.use((_req, res) => res.sendFile(path.join(root, "dist/index.html")));
} else {
  const { createServer } = await import("vite");
  const vite = await createServer({
    root,
    server: { middlewareMode: true },
    appType: "spa",
  });
  app.use(vite.middlewares);
}
const port = Number(process.env.PORT || 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw Error("PORT 必须是 1–65535 的整数");
app.listen(port, "127.0.0.1", () =>
  console.log(`Skill 管理器：http://127.0.0.1:${port}`),
);

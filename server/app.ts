import express from "express";
import { z } from "zod";
import { Manager } from "./service.js";
import { HooksService } from "./hooks-service.js";
import { RulesService } from "./rules-service.js";
import { openInSystemEditor, type SystemFileOpener } from "./opener.js";
import { Failure } from "./storage.js";
export function createApp(
  manager: Manager,
  runtime?: { root: string; instance: string | null },
  options?: { openFile?: SystemFileOpener },
) {
  const app = express();
  const hooksService = new HooksService(manager.repository);
  const rulesService = new RulesService(manager.repository);
  const openFile = options?.openFile ?? openInSystemEditor;
  app.use((req, res, next) => {
    const host = req.headers.host || "";
    const origin = req.headers.origin;
    if (
      !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) ||
      (origin && origin !== `http://${host}`)
    ) {
      res.status(403).json({
        error: { code: "PATH_NOT_ALLOWED", message: "仅允许本机同源请求" },
      });
      return;
    }
    next();
  });
  app.use(express.json({ limit: "4mb" }));
  if (runtime) {
    app.get("/api/health", (_req, res) =>
      res.json({ service: "skill-manager", ...runtime }),
    );
  }
  const route =
    (fn: (req: any) => Promise<any>) =>
    async (req: any, res: any, next: any) => {
      try {
        res.json({ data: await fn(req) });
      } catch (e) {
        next(e);
      }
    };
  app.get(
    "/api/directories",
    route(() => manager.directories()),
  );
  app.post(
    "/api/directories",
    route((req) =>
      manager.register(
        z.object({ path: z.string().trim().min(1) }).parse(req.body).path,
      ),
    ),
  );
  app.delete(
    "/api/directories/:id",
    route((req) => manager.remove(req.params.id)),
  );
  app.get(
    "/api/skills",
    route(async (req) => {
      const filters = z
        .object({
          query: z.string().optional(),
          directoryId: z.string().optional(),
          favorite: z.enum(["true", "false"]).optional(),
          tag: z.string().optional(),
          diagnostic: z.enum(["healthy", "warning", "error"]).optional(),
          sort: z
            .enum(["modifiedAt:asc", "modifiedAt:desc"])
            .default("modifiedAt:desc"),
        })
        .strict()
        .parse(req.query);
      const data = await manager.unifiedSkills();
      const query = (filters.query || "").toLocaleLowerCase();
      data.skills = data.skills
        .filter((s) =>
          `${s.name} ${s.description} ${(s.tags || []).join(" ")}`
            .toLocaleLowerCase()
            .includes(query),
        )
        .filter(
          (s) =>
            !filters.directoryId ||
            s.instances.some(
              (instance: any) => instance.directoryId === filters.directoryId,
            ),
        )
        .filter(
          (s) =>
            filters.favorite === undefined ||
            Boolean(s.favorite) === (filters.favorite === "true"),
        )
        .filter((s) => !filters.tag || (s.tags || []).includes(filters.tag))
        .filter(
          (s) =>
            !filters.diagnostic || s.diagnosticStatus === filters.diagnostic,
        )
        .sort(
          (a, b) =>
            (a.modifiedAt || "").localeCompare(b.modifiedAt || "") *
              (filters.sort.endsWith("asc") ? 1 : -1) ||
            a.realPath.localeCompare(b.realPath),
        );
      return data;
    }),
  );
  app.get(
    "/api/skills/:id",
    route(async (req) => {
      return manager.detail(req.params.id);
    }),
  );
  app.put(
    "/api/skills/:id/meta",
    route((req) => {
      const body = z
        .object({
          favorite: z.boolean().optional(),
          tags: z.array(z.string().trim().min(1).max(32)).max(20).optional(),
        })
        .strict()
        .parse(req.body);
      return manager.updateMeta(req.params.id, body);
    }),
  );
  app.get(
    "/api/skills/:id/files",
    route((req) => {
      const { path: relativePath } = z
        .object({ path: z.string().trim().min(1).max(500) })
        .strict()
        .parse(req.query);
      return manager.readAuxiliaryFile(req.params.id, relativePath);
    }),
  );
  app.post(
    "/api/skills/:id/open",
    route(async (req) => {
      const body = z
        .object({
          relativePath: z.string().trim().min(1).max(500).optional(),
        })
        .strict()
        .parse(req.body ?? {});
      const target = await manager.resolveOpenTarget(
        req.params.id,
        body.relativePath,
      );
      await openFile(target);
      return { opened: true, path: target };
    }),
  );
  app.get(
    "/api/skills/:id/backups",
    route((req) => manager.listBackups(req.params.id)),
  );
  app.get(
    "/api/skills/:id/backups/:backupId",
    route((req) => manager.readBackup(req.params.id, req.params.backupId)),
  );
  app.post(
    "/api/skills/:id/backups/:backupId/restore",
    route((req) => {
      const body = z
        .object({
          expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
          force: z.boolean().default(false),
        })
        .strict()
        .parse(req.body);
      return manager.restoreBackup(
        req.params.id,
        req.params.backupId,
        body.expectedFingerprint,
        body.force,
      );
    }),
  );
  app.put(
    "/api/skills/:id/default-directory",
    route((req) => {
      const body = z
        .object({ directoryId: z.string().nullable() })
        .strict()
        .parse(req.body);
      return manager.setDefaultDirectory(req.params.id, body.directoryId);
    }),
  );
  app.post(
    "/api/skills/:id/sync-from-primary",
    route((req) => {
      const body = z
        .object({
          targetDirectoryId: z.string().min(1),
          primaryDirectoryId: z.string().min(1),
          expectedTargetFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
          expectedPrimaryFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .strict()
        .parse(req.body);
      return manager.syncFromPrimary(req.params.id, body);
    }),
  );
  app.post(
    "/api/skills/:id/install",
    route((req) => {
      const body = z
        .object({ directoryId: z.string() })
        .strict()
        .parse(req.body);
      return manager.install(req.params.id, body.directoryId);
    }),
  );
  app.get(
    "/api/operations",
    route(async (req) => {
      const { limit } = z
        .object({ limit: z.coerce.number().int().min(1).max(100).default(10) })
        .strict()
        .parse(req.query);
      return { operations: await manager.operations(limit) };
    }),
  );
  const exportSchema = z
    .object({
      skillIds: z
        .array(z.string())
        .min(1)
        .max(100)
        .refine((ids) => new Set(ids).size === ids.length),
    })
    .strict();
  app.post(
    "/api/skills/import/preview",
    express.raw({ type: "application/zip", limit: "101mb" }),
    route((req) => {
      const { directoryId } = z
        .object({ directoryId: z.string().min(1) })
        .strict()
        .parse(req.query);
      if (!Buffer.isBuffer(req.body))
        throw new Failure("VALIDATION_ERROR", "请选择 ZIP 分享包");
      return manager.importPreview(req.body, directoryId);
    }),
  );
  app.post(
    "/api/skills/import",
    route((req) =>
      manager.importSkills(
        z
          .object({
            importId: z.string().uuid(),
            expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
            decisions: z
              .array(
                z
                  .object({
                    directoryName: z.string().min(1),
                    action: z.enum(["install", "overwrite", "skip"]),
                  })
                  .strict(),
              )
              .max(100),
          })
          .strict()
          .parse(req.body),
      ),
    ),
  );
  app.post(
    "/api/skills/export/preview",
    route((req) =>
      manager.exportPreview(exportSchema.parse(req.body).skillIds),
    ),
  );
  app.post("/api/skills/export", async (req, res, next) => {
    try {
      const body = exportSchema
        .extend({ expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/) })
        .strict()
        .parse(req.body);
      const archive = await manager.exportZip(
        body.skillIds,
        body.expectedFingerprint,
      );
      res.set({
        "Content-Type": "application/zip",
        "Content-Disposition": 'attachment; filename="skills-share.zip"',
        "Cache-Control": "no-store",
      });
      res.send(archive);
    } catch (error) {
      next(error);
    }
  });
  const copySchema = z
    .object({
      skillIds: z.array(z.string()).min(1),
      targetDirectoryIds: z.array(z.string()).min(1),
    })
    .strict();
  app.post(
    "/api/skills/copy/preview",
    route((req) => manager.copyPreview(copySchema.parse(req.body))),
  );
  app.post(
    "/api/skills/copy",
    route((req) => {
      const body = copySchema
        .extend({
          mode: z.enum(["skill_md_only", "full_directory"]),
          decisions: z
            .array(
              z
                .object({
                  skillId: z.string(),
                  targetDirectoryId: z.string(),
                  action: z.enum(["skip", "overwrite", "cancel"]),
                })
                .strict(),
            )
            .default([]),
        })
        .strict()
        .parse(req.body);
      return manager.copy(body);
    }),
  );
  app.put(
    "/api/skills/:id",
    route((req) => {
      const body = z
        .object({
          content: z.string(),
          expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
          force: z.boolean().default(false),
          description: z.string().max(500).optional(),
        })
        .parse(req.body);
      return manager.save(
        req.params.id,
        body.content,
        body.expectedFingerprint,
        body.force,
        body.description,
      );
    }),
  );
  app.post(
    "/api/skills",
    route((req) => {
      const body = z
        .object({
          targetDirectoryIds: z.array(z.string()).min(1).optional(),
          targetDirectoryId: z.string().optional(),
          directoryName: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
          content: z.string().optional(),
          name: z.string().optional(),
          description: z.string().optional(),
          whenToUse: z.string().optional(),
          instructions: z.string().optional(),
        })
        .refine(
          (value) =>
            value.targetDirectoryIds?.length || value.targetDirectoryId,
          { message: "至少选择一个目标目录", path: ["targetDirectoryIds"] },
        )
        .refine(
          (value) =>
            value.content !== undefined ||
            [
              value.name,
              value.description,
              value.whenToUse,
              value.instructions,
            ].every((item) => item !== undefined),
          { message: "必须提供文件内容或完整的结构化字段", path: ["content"] },
        )
        .parse(req.body);
      return manager.create({
        targetDirectoryIds: body.targetDirectoryIds || [
          body.targetDirectoryId!,
        ],
        directoryName: body.directoryName,
        content: body.content,
        name: body.name,
        description: body.description,
        whenToUse: body.whenToUse,
        instructions: body.instructions,
      });
    }),
  );
  const syncSchema = z
    .object({
      sourceDirectoryId: z.string(),
      targetDirectoryIds: z.array(z.string()).min(1),
    })
    .strict();
  app.post(
    "/api/skills/sync/preview",
    route((req) => manager.syncPreview(syncSchema.parse(req.body))),
  );
  app.post(
    "/api/skills/sync",
    route((req) => {
      const body = syncSchema
        .extend({
          decisions: z
            .array(
              z
                .object({
                  sourceSkillId: z.string(),
                  targetDirectoryId: z.string(),
                  action: z.enum(["skip", "overwrite", "cancel"]),
                })
                .strict(),
            )
            .default([]),
        })
        .strict()
        .parse(req.body);
      return manager.sync(body);
    }),
  );
  const hookAgentSchema = z.enum(["antigravity", "codex", "claude", "gemini"]);
  const hookRulePayloadSchema = z
    .object({
      name: z.string().trim().max(120).optional(),
      event: z.string().trim().min(1).max(80),
      matcher: z.string().trim().max(300).optional(),
      command: z.string().trim().min(1).max(2000),
      timeout: z.number().positive().max(3600).optional(),
      enabled: z.boolean().optional(),
      expectedFingerprint: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    })
    .strict();

  app.get(
    "/api/hooks/meta",
    route(async () => ({
      agents: hooksService.agents(),
      presets: await hooksService.presets(),
    })),
  );
  app.get(
    "/api/hooks/sources",
    route(() => hooksService.sources()),
  );
  app.post(
    "/api/hooks/sources",
    route((req) =>
      hooksService.registerSource(
        z
          .object({
            agent: hookAgentSchema,
            path: z.string().trim().min(1),
            label: z.string().trim().max(120).optional(),
          })
          .strict()
          .parse(req.body),
      ),
    ),
  );
  app.delete(
    "/api/hooks/sources/:sourceId",
    route((req) => hooksService.removeSource(req.params.sourceId)),
  );
  app.post(
    "/api/hooks/sources/:sourceId/open",
    route(async (req) => {
      const target = await hooksService.resolveOpenTarget(req.params.sourceId);
      await openFile(target);
      return { opened: true, path: target };
    }),
  );
  app.get(
    "/api/hooks",
    route((req) => {
      const filters = z
        .object({
          agent: hookAgentSchema.optional(),
          sourceId: z.string().min(1).optional(),
          event: z.string().min(1).optional(),
          query: z.string().optional(),
        })
        .strict()
        .parse(req.query);
      return hooksService.listHooks(filters);
    }),
  );
  app.post(
    "/api/hooks",
    route((req) => {
      const body = hookRulePayloadSchema
        .extend({ sourceId: z.string().min(1) })
        .strict()
        .parse(req.body);
      const { sourceId, ...input } = body;
      return hooksService.createHook(sourceId, input);
    }),
  );
  app.put(
    "/api/hooks/rule",
    route((req) => {
      const body = hookRulePayloadSchema
        .extend({
          sourceId: z.string().min(1),
          localId: z.string().min(1),
        })
        .strict()
        .parse(req.body);
      const { sourceId, localId, ...input } = body;
      return hooksService.updateHook(sourceId, localId, input);
    }),
  );
  app.post(
    "/api/hooks/rule/toggle",
    route((req) => {
      const body = z
        .object({
          sourceId: z.string().min(1),
          localId: z.string().min(1),
          enabled: z.boolean(),
          expectedFingerprint: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        })
        .strict()
        .parse(req.body);
      return hooksService.toggleHook(
        body.sourceId,
        body.localId,
        body.enabled,
        body.expectedFingerprint,
      );
    }),
  );
  app.post(
    "/api/hooks/rule/delete",
    route((req) => {
      const body = z
        .object({
          sourceId: z.string().min(1),
          localId: z.string().min(1),
          expectedFingerprint: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        })
        .strict()
        .parse(req.body);
      return hooksService.deleteHook(
        body.sourceId,
        body.localId,
        body.expectedFingerprint,
      );
    }),
  );

  const ruleAgentSchema = z.enum([
    "claude",
    "codex",
    "gemini",
    "cursor",
    "windsurf",
    "copilot",
    "cline",
    "antigravity",
    "custom",
  ]);

  app.get(
    "/api/rules/meta",
    route(async () => ({
      agents: rulesService.agents(),
      presets: await rulesService.presets(),
    })),
  );
  app.post(
    "/api/rules/scan-project",
    route((req) => {
      const body = z
        .object({ projectPath: z.string().trim().min(1) })
        .strict()
        .parse(req.body);
      return rulesService.scanProject(body.projectPath);
    }),
  );
  app.get(
    "/api/rules",
    route((req) => {
      const filters = z
        .object({
          agent: ruleAgentSchema.optional(),
          scope: z.enum(["global", "project"]).optional(),
          query: z.string().optional(),
        })
        .strict()
        .parse(req.query);
      return rulesService.sources(filters);
    }),
  );
  app.post(
    "/api/rules",
    route((req) => {
      const body = z
        .object({
          agent: ruleAgentSchema,
          path: z.string().trim().min(1),
          label: z.string().trim().max(120).optional(),
          scope: z.enum(["global", "project"]).optional(),
        })
        .strict()
        .parse(req.body);
      return rulesService.registerSource(body);
    }),
  );
  app.delete(
    "/api/rules/:sourceId",
    route((req) => rulesService.removeSource(req.params.sourceId)),
  );
  app.get(
    "/api/rules/:sourceId",
    route((req) => rulesService.detail(req.params.sourceId)),
  );
  app.post(
    "/api/rules/:sourceId/open",
    route(async (req) => {
      const target = await rulesService.resolveOpenTarget(req.params.sourceId);
      await openFile(target);
      return { opened: true, path: target };
    }),
  );
  app.put(
    "/api/rules/:sourceId",
    route((req) => {
      const body = z
        .object({
          content: z.string(),
          expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
          force: z.boolean().default(false),
        })
        .strict()
        .parse(req.body);
      return rulesService.save(
        req.params.sourceId,
        body.content,
        body.expectedFingerprint,
        body.force,
      );
    }),
  );
  app.get(
    "/api/rules/:sourceId/backups/:backupId",
    route((req) =>
      rulesService.readBackup(req.params.sourceId, req.params.backupId),
    ),
  );
  app.post(
    "/api/rules/:sourceId/backups/:backupId/restore",
    route((req) => {
      const body = z
        .object({
          expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
          force: z.boolean().default(false),
        })
        .strict()
        .parse(req.body);
      return rulesService.restoreBackup(
        req.params.sourceId,
        req.params.backupId,
        body.expectedFingerprint,
        body.force,
      );
    }),
  );

  app.use("/api", (_req, res) => {
    res
      .status(404)
      .json({ error: { code: "NOT_FOUND", message: "接口不存在" } });
  });
  app.use((error: any, _req: any, res: any, _next: any) => {
    if (error.type === "entity.too.large") {
      res.status(413).json({
        error: {
          code: "REQUEST_TOO_LARGE",
          message: "上传或请求内容超过大小限制",
        },
      });
      return;
    }
    const validation =
      error instanceof z.ZodError || error.type === "entity.parse.failed";
    res
      .status(validation ? 400 : error instanceof Failure ? error.status : 500)
      .json({
        error: {
          code: validation ? "VALIDATION_ERROR" : error.code || "IO_ERROR",
          message: validation ? "请求参数不符合要求" : error.message,
          details: validation ? error.issues : {},
        },
      });
  });
  return app;
}

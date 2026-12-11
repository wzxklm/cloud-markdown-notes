import cors from "@fastify/cors";
import Fastify from "fastify";
import type { ApiSuccess, HealthStatus } from "../shared/api";
import { apiSuccess } from "../shared/api";
import { apiError } from "../shared/errors";
import { ensureAdminUser, redactMcpUrl, registerAuthRoutes } from "./auth";
import type { AppConfig } from "./config";
import { registerImageUpload } from "./image-upload";
import { registerContentRoutes } from "./content";
import { getDatabase, type Database } from "./db";
import { registerExtensionRoutes } from "./extensions";
import { changedPaths, recordDirtyTimes, registerVersionRoutes } from "./version";
import { registerMcpKeyRoutes } from "./mcp-keys";
import { registerMcpRoutes } from "./mcp";
import type Stripe from "stripe";
import { expirePaidAccess } from "./access";
import rawBody from "fastify-raw-body";
import { registerBillingRoutes } from "./billing";
import { ensureUserGitWorkspace, assertWorkspaceWritable, WorkspaceError } from "./workspace";

export type AppDependencies = {
  database?: Database;
  stripe?: Stripe;
};

export function buildApp(config: AppConfig, dependencies: AppDependencies = {}) {
  const app = Fastify({
    rewriteUrl: redactMcpUrl,
    logger: config.appEnv !== "test"
  });
  const db = dependencies.database ?? getDatabase(config);

  void app.register(cors, {
    origin: true
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof WorkspaceError) {
      void reply
        .status(error.statusCode)
        .send({ error: { code: error.code, message: error.message, ...error.details } });
      return;
    }

    if (error && typeof error === "object" && "code" in error && error.code === "23505") {
      return reply
        .status(409)
        .send(apiError("USER_ALREADY_EXISTS", "That username or email is already registered."));
    }
    app.log.error(error);
    void reply.status(500).send(apiError("INTERNAL_ERROR", "Internal server error."));
  });

  app.addHook("onReady", async () => {
    await ensureAdminUser(config, db);
  });

  app.get<{ Reply: ApiSuccess<HealthStatus> }>("/api/health", async () => {
    await db.query("select 1");
    const writable = await assertWorkspaceWritable(config.workspaceRoot);

    return apiSuccess({
      status: "ok",
      appEnv: config.appEnv,
      database: "ok",
      workspace: {
        root: config.workspaceRoot,
        writable
      }
    });
  });

  registerAuthRoutes(app, config, db);
  // Serialize access to each workspace across HTTP, CLI and injected MCP requests.
  const workspaceQueues = new Map<string, Promise<void>>();
  app.addHook("onRoute", (route) => {
    if (
      !/^\/api\/(notes|folders|version|import|shares|tree|search|export)(?:[/.]|$)/.test(route.url)
    )
      return;
    const handle = route.handler;
    route.handler = async function (request, reply) {
      const key = request.currentUser?.id;
      if (!key) return handle.call(this, request, reply);
      const previous = workspaceQueues.get(key);
      let release!: () => void;
      const ticket = new Promise<void>((resolve) => {
        release = resolve;
      });
      workspaceQueues.set(key, ticket);
      await previous;
      try {
        const writes =
          request.method !== "GET" &&
          !route.url.startsWith("/api/search") &&
          !route.url.startsWith("/api/export") &&
          route.url !== "/api/import/upload" &&
          route.url !== "/api/import/dry-run";
        if (!writes) return await handle.call(this, request, reply);
        const workspace = await ensureUserGitWorkspace(config.workspaceRoot, key);
        const before = await changedPaths(workspace);
        const result = await handle.call(this, request, reply);
        await recordDirtyTimes(workspace, before);
        return result;
      } finally {
        release();
        if (workspaceQueues.get(key) === ticket) workspaceQueues.delete(key);
      }
    };
  });
  registerImageUpload(app, config, db);
  registerContentRoutes(app, config, db);
  registerVersionRoutes(app, config, db);
  registerExtensionRoutes(app, config, db);
  registerMcpRoutes(app, config, db);
  registerMcpKeyRoutes(app, config, db);
  void app.register(async (billingApp) => {
    await billingApp.register(rawBody, {
      field: "rawBody",
      global: false,
      encoding: "utf8",
      runFirst: true
    });
    registerBillingRoutes(billingApp, config, db, dependencies.stripe);
  });
  let expiryTimer: ReturnType<typeof setInterval>;
  app.addHook("onReady", async () => {
    await expirePaidAccess(db);
    expiryTimer = setInterval(() => {
      void expirePaidAccess(db).catch((error) => app.log.error(error));
    }, 60_000);
    expiryTimer.unref();
  });
  app.addHook("onClose", async () => {
    clearInterval(expiryTimer);
  });

  return app;
}

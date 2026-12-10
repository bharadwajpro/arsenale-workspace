#!/usr/bin/env bun
/**
 * Arsenale Workspace server. One process serves:
 *
 *   /          the web UI, for people
 *   /api/...   the JSON API the UI uses
 *   /mcp       the standard Arsenale MCP endpoint, for agents
 *
 * Environment:
 *   PORT                  default 4320
 *   ARSENALE_DB           SQLite file, default ~/.arsenale/workspace.db
 *   ANTHROPIC_API_KEY     or an `ant auth login` profile, with ARSENALE_LLM=anthropic, lets the
 *                         server run people's delegates with Claude. Without it, delegates wait.
 */
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpServer, DEFAULTS_DIR, Engine, providersFromEnv, seedDefaults, SqliteStorage } from "@arsenale/server";
import { createApi } from "./api";
import index from "./web/index.html";

const log = (msg: string) => console.error(`[workspace] ${msg}`);

const dbPath = process.env.ARSENALE_DB ?? join(homedir(), ".arsenale", "workspace.db");
mkdirSync(dirname(dbPath), { recursive: true });
const engine = new Engine({ storage: new SqliteStorage(dbPath), providers: providersFromEnv(), onBackgroundError: (l, e) => log(`${l} failed: ${e}`) });
const { added } = await seedDefaults(engine, process.env.ARSENALE_DEFAULTS ?? DEFAULTS_DIR);
if (added.length) log(`added defaults: ${added.join(", ")}`);

// Review deadlines: escalate or decide overdue artifacts.
setInterval(() => engine.sweep().catch((e) => log(`sweep failed: ${e}`)), 60_000);

const api = createApi(engine);

const server = Bun.serve({
  port: Number(process.env.PORT ?? 4320),
  idleTimeout: 0,
  development: process.env.NODE_ENV !== "production",
  routes: { "/": index },
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.startsWith("/api/")) return api(req);
    if (path === "/mcp") {
      // Stateless: a fresh MCP server and transport per request; all state lives in the engine.
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await createMcpServer(engine).connect(transport);
      return transport.handleRequest(req);
    }
    return new Response("Not found", { status: 404 });
  },
});

const models = engine.providers?.list().join(", ") || "none (delegates wait for a client)";
log(`open ${server.url}  ·  agents connect to ${server.url}mcp  ·  db ${dbPath}  ·  models: ${models}`);

#!/usr/bin/env bun
/**
 * Arsenale Workspace server. One process serves:
 *
 *   /          the web UI, for people
 *   /api/...   the JSON API the UI uses
 *   /mcp       the standard Arsenale MCP endpoint, for agents (needs a token)
 *
 * Environment:
 *   PORT                  default 4320
 *   HOST                  address to listen on, default 127.0.0.1 (this machine only)
 *   ARSENALE_DB           SQLite file, default ~/.arsenale/workspace.db. A token for the agents on
 *                         this machine is written next to it, to `agent-token`, one for running people's
 *                         delegates to `delegate-token`, and projects are kept in `projects.json`.
 *   ANTHROPIC_API_KEY     or an `ant auth login` profile, with ARSENALE_LLM=anthropic, lets the
 *                         server run people's delegates with Claude. Without it, delegates wait.
 */
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULTS_DIR, Engine, providersFromEnv, seedDefaults, SqliteStorage } from "@arsenale/server";
import { createApi } from "./api";
import { Auth } from "./auth";
import { createMcpHandler } from "./mcp-auth";
import { Projects } from "./projects";
import index from "./web/index.html";

const log = (msg: string) => console.error(`[workspace] ${msg}`);

const dbPath = process.env.ARSENALE_DB ?? join(homedir(), ".arsenale", "workspace.db");
mkdirSync(dirname(dbPath), { recursive: true });
const engine = new Engine({ storage: new SqliteStorage(dbPath), providers: providersFromEnv(), onBackgroundError: (l, e) => log(`${l} failed: ${e}`) });
const { added } = await seedDefaults(engine, process.env.ARSENALE_DEFAULTS ?? DEFAULTS_DIR);
if (added.length) log(`added defaults: ${added.join(", ")}`);

// Review deadlines: escalate or decide overdue artifacts.
setInterval(() => engine.sweep().catch((e) => log(`sweep failed: ${e}`)), 60_000);

// It holds password hashes, so only this user may read it. SQLite gives its -wal and -shm files the same mode.
for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) if (existsSync(f)) chmodSync(f, 0o600);
const auth = new Auth(dbPath);
for (const kind of ["agent", "delegate"] as const) {
  if (kind === "delegate" && engine.providers) continue; // the server runs delegates itself
  const note = await auth.ensureTokenFile(join(dirname(dbPath), `${kind}-token`), kind);
  if (note) log(note);
}

const api = createApi(engine, auth, new Projects(join(dirname(dbPath), "projects.json")));
const mcp = createMcpHandler(engine, auth);

const server = Bun.serve({
  port: Number(process.env.PORT ?? 4320),
  hostname: process.env.HOST ?? "127.0.0.1",
  idleTimeout: 0,
  // Development mode shows anyone who can open the page the source, with its paths on this machine.
  development: process.env.NODE_ENV === "development",
  routes: { "/": index },
  maxRequestBodySize: 4 * 1024 * 1024,
  async fetch(req, server) {
    const path = new URL(req.url).pathname;
    if (path.startsWith("/api/")) return api(req, server.requestIP(req)?.address);
    if (path === "/mcp") return mcp(req);
    return new Response("Not found", { status: 404 });
  },
});

const models = engine.providers?.list().join(", ") || "none (delegates wait for a client)";
log(`open ${server.url}  ·  agents connect to ${server.url}mcp  ·  db ${dbPath}  ·  models: ${models}`);
if (auth.setupOpen()) log("nobody has a password yet: open the page to set up the workspace");

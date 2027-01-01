#!/usr/bin/env bun
/**
 * Run Arsenale Workspace's agents against a workspace's MCP endpoint.
 *
 *   AGENTS=researcher,builder      which agents to run (default: both)
 *   ARSENALE_URL                   default http://localhost:4320/mcp
 *   ARSENALE_TOKEN                 agent token for the workspace. Without it, the token the server
 *                                  wrote next to its database (ARSENALE_DB) is used
 *   ARSENALE_TOKEN_FILE            read the token from this file instead
 *   POLL_SECONDS                   how often each agent looks for work (default 10)
 *
 * Researcher: Claude on the Anthropic API (`ant auth login`, or ANTHROPIC_API_KEY).
 *   RESEARCHER_MODEL               default claude-opus-5-5
 * Builder: Claude Code and GitHub (`claude` and `gh` signed in).
 *   BUILDER_MODEL                  model for Claude Code (default: Claude Code's own)
 *   BUILDER_CREATE_REPOS=true      let it create private repos for new projects
 *   BUILDER_MERGE_ON_APPROVAL=false  leave approved pull requests for a person to merge
 */
import { Arsenale } from "./arsenale";
import { builder } from "./builder";
import { researcher } from "./researcher";
import { startWorker, type Worker } from "./runner";
import { readToken } from "./token";

const url = process.env.ARSENALE_URL ?? "http://localhost:4320/mcp";
const pollMs = Number(process.env.POLL_SECONDS ?? 10) * 1000;
const wanted = (process.env.AGENTS ?? "researcher,builder").split(",").map((s) => s.trim()).filter(Boolean);

const available: Record<string, () => Worker> = {
  researcher: () => researcher({ model: process.env.RESEARCHER_MODEL }),
  builder: () =>
    builder({
      model: process.env.BUILDER_MODEL,
      createRepos: process.env.BUILDER_CREATE_REPOS === "true",
      mergeOnApproval: process.env.BUILDER_MERGE_ON_APPROVAL !== "false",
    }),
};

/** Say what to fix, without a stack trace. */
const fail = (e: unknown): never => {
  const message = e instanceof Error ? e.message : String(e);
  console.error(`[agents] ${/unable to connect/i.test(message) ? `can't reach the workspace at ${url}. Is the server running?` : message}`);
  process.exit(1);
};

let token = "";
try {
  token = readToken();
} catch (e) {
  fail(e);
}

const arsenale = new Arsenale(url, token);
for (const name of wanted) {
  const make = available[name];
  if (!make) throw new Error(`unknown agent ${name} (available: ${Object.keys(available).join(", ")})`);
  const worker = make();
  await arsenale.ensureAgent({ id: worker.id, name: worker.name, description: worker.description, handles: worker.handles }).catch(fail);
  startWorker(worker, arsenale.forAgent(worker.id), pollMs);
  console.error(`[agents] ${worker.name} is looking for ${worker.handles.join(" and ")} proposals at ${url}`);
}

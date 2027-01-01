#!/usr/bin/env bun
/**
 * Run Arsenale Workspace's agents against a workspace's MCP endpoint.
 *
 *   AGENTS=researcher,builder,delegates   which to run (default: all)
 *   ARSENALE_URL                   default http://localhost:4320/mcp
 *   ARSENALE_TOKEN                 agent token for the workspace. Without it, the token the server
 *                                  wrote next to its database (ARSENALE_DB) is used
 *   ARSENALE_TOKEN_FILE            read the token from this file instead
 *   ARSENALE_PROJECTS              file with the projects and their directories (default: the one the
 *                                  server keeps next to its database)
 *   ARSENALE_PRIVATE               file with what must never reach GitHub, one per line (default:
 *                                  private.txt next to the database)
 *   ARSENALE_DELEGATE_TOKENS_FILE  personal tokens of the people whose delegates run here, one per line
 *                                  (default: delegate-tokens next to the database)
 *   REX_SESSION_NAME               Rex session the agents open their tabs in (default: arsenale)
 *   POLL_SECONDS                   how often each agent looks for work (default 10)
 *
 * All of them run Claude Code (`claude`, signed in) in a tab of the Rex server on this machine (`rex`).
 * The builder, and delegates that look at pull requests, also need GitHub (`gh` signed in).
 *   RESEARCHER_MODEL               model for the researcher (default: Claude Code's own)
 *   BUILDER_MODEL                  model for the builder (default: Claude Code's own)
 *   DELEGATES_MODEL                model for the delegates (default: Claude Code's own)
 *   BUILDER_CREATE_REPOS=false     don't let it create a private repo for a new project
 *   BUILDER_MERGE_ON_APPROVAL=false  leave approved pull requests for a person to merge
 */
import { Arsenale } from "./arsenale";
import { builder } from "./builder";
import { delegates, readDelegateTokens, startDelegates } from "./delegates";
import { researcher } from "./researcher";
import { startWorker, type Worker } from "./runner";
import { rex } from "./terminal";
import { readToken } from "./token";

const url = process.env.ARSENALE_URL ?? "http://localhost:4320/mcp";
const pollMs = Number(process.env.POLL_SECONDS ?? 10) * 1000;
const wanted = (process.env.AGENTS ?? "researcher,builder,delegates").split(",").map((s) => s.trim()).filter(Boolean);

const terminal = rex({ session: process.env.REX_SESSION_NAME });
const available: Record<string, () => Worker> = {
  researcher: () => researcher({ terminal, model: process.env.RESEARCHER_MODEL }),
  builder: () =>
    builder({
      terminal,
      model: process.env.BUILDER_MODEL,
      createRepos: process.env.BUILDER_CREATE_REPOS !== "false",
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
  if (name === "delegates") {
    startDelegates(delegates({ terminal, model: process.env.DELEGATES_MODEL }), (t) => new Arsenale(url, t), readDelegateTokens, pollMs);
    console.error("[agents] Delegates run for everyone with a personal token in the delegate-tokens file");
    continue;
  }
  const make = available[name];
  if (!make) throw new Error(`unknown agent ${name} (available: ${[...Object.keys(available), "delegates"].join(", ")})`);
  const worker = make();
  await arsenale.ensureAgent({ id: worker.id, name: worker.name, description: worker.description, handles: worker.handles }).catch(fail);
  startWorker(worker, arsenale.forAgent(worker.id), pollMs);
  console.error(`[agents] ${worker.name} is looking for ${worker.handles.join(" and ")} proposals at ${url}`);
}

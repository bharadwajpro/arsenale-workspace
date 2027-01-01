/** Where the agents and delegates get their workspace tokens. */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** ARSENALE_TOKEN, or else the file the server writes next to its database. */
export function readToken(env: Record<string, string | undefined> = process.env): string {
  const given = env.ARSENALE_TOKEN?.trim();
  if (given) return given;
  const file = env.ARSENALE_TOKEN_FILE ?? join(dirname(env.ARSENALE_DB ?? join(homedir(), ".arsenale", "workspace.db")), "agent-token");
  const help = "Start the workspace server on this machine once so it writes one, or create an agent token in the workspace under Settings and set ARSENALE_TOKEN";
  let token: string;
  try {
    token = readFileSync(file, "utf8").trim();
  } catch (e) {
    throw new Error(`no agent token: can't read ${file} (${(e as { code?: string }).code ?? e}). ${help}`);
  }
  if (!token) throw new Error(`no agent token: ${file} is empty. ${help}`);
  return token;
}

/**
 * The token for running people's delegates: ARSENALE_DELEGATE_TOKEN_FILE, or else the file the server
 * writes next to its database. None when there is no such file, as on another machine.
 */
export function readDelegateToken(env: Record<string, string | undefined> = process.env): string | undefined {
  const file = env.ARSENALE_DELEGATE_TOKEN_FILE ?? join(dirname(env.ARSENALE_DB ?? join(homedir(), ".arsenale", "workspace.db")), "delegate-token");
  return existsSync(file) ? readFileSync(file, "utf8").trim() || undefined : undefined;
}

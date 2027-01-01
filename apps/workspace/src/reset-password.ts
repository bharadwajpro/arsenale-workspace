#!/usr/bin/env bun
/**
 * Print a one-time link for someone who forgot their password. Run it on the server machine:
 *
 *   bun run reset-password <name or email or id>
 *
 * Uses the same ARSENALE_DB and PORT as the server, which may be running. The old password keeps
 * working until the link is used.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "@arsenale/server";
import type { Person } from "@arsenale/spec";
import { Auth } from "./auth";

const fail = (msg: string): never => {
  console.error(msg);
  process.exit(1);
};

const wanted = process.argv.slice(2).join(" ").trim();
if (!wanted) fail("usage: bun run reset-password <name or email or id>");
const dbPath = process.env.ARSENALE_DB ?? join(homedir(), ".arsenale", "workspace.db");
if (!existsSync(dbPath)) fail(`there is no workspace database at ${dbPath} (set ARSENALE_DB if it is somewhere else)`);

const people = await new SqliteStorage(dbPath).collection<Person>("people").list();
const same = (v?: string) => v?.trim().toLowerCase() === wanted.toLowerCase();
const byId = people.filter((p) => p.id === wanted);
const matches = byId.length ? byId : people.filter((p) => same(p.email) || same(p.name));
if (!matches.length) fail(`nobody here has the name, email or id "${wanted}"`);
if (matches.length > 1) fail(`more than one person matches; use an id:\n${matches.map((p) => `  ${p.id}  ${p.name}  ${p.email ?? ""}`).join("\n")}`);
const person = matches[0]!;
if (!person.active) fail(`${person.name} is deactivated`);

const code = await new Auth(dbPath).createInvite(person.id, { reset: true });
console.log(`One-time link for ${person.name}. It works once, within 7 days:

  http://localhost:${process.env.PORT ?? 4320}/#/join/${code}

If people open the workspace at another address, use that address in place of the one above.`);

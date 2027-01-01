/** The projects people added in the workspace: a name, and the directory on this machine it lives in. */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Proposal } from "@arsenale/spec";

export type Project = { name: string; directory: string };

/** ARSENALE_PROJECTS, or else the file the server keeps next to its database. Read each time, so changes apply at once. */
export function readProjects(env: Record<string, string | undefined> = process.env): Project[] {
  const file = env.ARSENALE_PROJECTS ?? join(dirname(env.ARSENALE_DB ?? join(homedir(), ".arsenale", "workspace.db")), "projects.json");
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Project[];
  } catch (e) {
    if ((e as { code?: string }).code === "ENOENT") return [];
    throw new Error(`can't read the projects in ${file}: ${e instanceof Error ? e.message : e}`);
  }
}

/** The project a proposal is about, if it names one. Only directories someone added are ever used. */
export const projectOf = (p: Proposal, projects = readProjects()): Project | undefined => projects.find((x) => p.systems.includes(x.name));

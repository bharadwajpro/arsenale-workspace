/**
 * Projects: a name people pick on a proposal, and the directory on this machine where agents work on
 * it. Kept in a file next to the database rather than in it, because the agents read it too. A
 * proposal carries only the name (in `systems`), so it can't send an agent to any other directory.
 */
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { HttpError } from "./http";

export type Project = { name: string; directory: string };

/** What is inside a directory, for picking one. Only other directories: nothing else can be a project. */
export type Listing = { path: string; parent: string | null; directories: { name: string; path: string; git: boolean }[] };

const invalid = (message: string) => new HttpError(400, "invalid", message);

/** The full path of a directory as a person types it, where `~` is the home directory. */
function fullPath(input: unknown): string {
  const given = typeof input === "string" ? input.trim() : "";
  const path = given === "~" || given.startsWith("~/") ? join(homedir(), given.slice(1)) : given;
  if (!isAbsolute(path)) throw invalid("give the directory's full path, like ~/Projects/my-app");
  return resolve(path);
}

/** The directories inside one, by name. Hidden ones are left out; their path can still be typed. */
export async function listDirectories(input: unknown): Promise<Listing> {
  const path = fullPath(input);
  const entries = await readdir(path, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") throw new HttpError(404, "not_found", `there is no directory ${path} on the server's machine`);
    if (e.code === "ENOTDIR") throw invalid(`${path} is not a directory`);
    if (e.code === "EACCES" || e.code === "EPERM") throw new HttpError(403, "forbidden", `the server isn't allowed to read ${path}`);
    throw invalid(`can't read ${path}`);
  });
  const exists = (p: string) => stat(p).catch(() => undefined);
  const found = await Promise.all(
    entries.map(async (e) => {
      if (e.name.startsWith(".") || !(e.isDirectory() || e.isSymbolicLink())) return [];
      const full = join(path, e.name);
      if (e.isSymbolicLink() && !(await exists(full))?.isDirectory()) return [];
      return [{ name: e.name, path: full, git: !!(await exists(join(full, ".git"))) }];
    }),
  );
  const parent = dirname(path);
  return { path, parent: parent === path ? null : parent, directories: found.flat().sort((a, b) => a.name.localeCompare(b.name)) };
}

export class Projects {
  constructor(private path: string) {}

  list(): Project[] {
    return existsSync(this.path) ? (JSON.parse(readFileSync(this.path, "utf8")) as Project[]) : [];
  }

  private save(projects: Project[]) {
    writeFileSync(`${this.path}.tmp`, `${JSON.stringify(projects, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${this.path}.tmp`, this.path);
  }

  add(input: { name?: unknown; directory?: unknown; create?: unknown }): Project {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 100) throw invalid("a project needs a name of at most 100 characters");
    const directory = fullPath(input.directory);
    if (directory === homedir() || directory === parse(directory).root) throw invalid("that directory holds more than one project; pick the project's own");
    const found = statSync(directory, { throwIfNoEntry: false });
    if (found && !found.isDirectory()) throw invalid(`${directory} is not a directory`);
    // The builder creates it: the server may not be allowed to write there.
    if (!found && input.create !== true) throw invalid(`there is no directory ${directory} on the server's machine. To start a new project there, tick "Create this directory"`);
    const projects = this.list();
    if (projects.some((p) => p.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, "conflict", `there is already a project named ${name}`);
    const project = { name, directory };
    this.save([...projects, project].sort((a, b) => a.name.localeCompare(b.name)));
    return project;
  }

  remove(name: string) {
    const projects = this.list();
    const rest = projects.filter((p) => p.name !== name);
    if (rest.length === projects.length) throw new HttpError(404, "not_found", "no such project");
    this.save(rest);
  }
}

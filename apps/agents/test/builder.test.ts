/** The builder against a real git repository, with a bare one as its remote and a stand-in for `gh`. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Artifact, Proposal } from "@arsenale/spec";
import { builder } from "../src/builder";
import { Waiting } from "../src/runner";
import { sh } from "../src/sh";
import type { Job } from "../src/terminal";

const PATH = process.env.PATH;
let root: string;
let dir: string;
let jobs: Job[];
/** What Claude Code does in the directory. */
let edit: (job: Job) => void | Promise<void>;
const tell = async () => {};
const git = (...args: string[]) => sh(["git", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd: dir });
const proposal = (id = "prp_1", systems = ["app"]) => ({ id, kind: "improvement", title: "Say hi", body: "", systems }) as unknown as Proposal;

const make = (o = {}) =>
  builder({
    private: ["Ada Example"],
    ...o,
    projects: () => [{ name: "app", directory: dir }],
    terminal: {
      run: async (job) => {
        jobs.push(job);
        await edit(job);
        return "Did it.";
      },
      forget: () => {},
    },
  });

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "arsenale-builder-"));
  dir = join(root, "app");
  jobs = [];
  edit = () => writeFileSync(join(dir, "hi.txt"), `hi ${jobs.length}\n`);
  mkdirSync(join(root, "bin"));
  // Merging is the one thing that must really happen on the remote.
  writeFileSync(
    join(root, "bin", "gh"),
    `#!/bin/sh
echo "$@" >> "${root}/gh.log"
case "$1 $2" in
  "repo view") echo '{"nameWithOwner":"me/app","defaultBranchRef":{"name":"main"}}' ;;
  "repo create") git init -q --bare -b main "${root}/new.git"; git -C "$6" remote add origin "${root}/new.git"; git -C "$6" push -q origin main ;;
  "pr create") cat > "${root}/body.md"; echo "https://github.com/me/app/pull/1" ;;
  "pr view") echo '{"state":"OPEN","baseRefName":"main"}' ;;
  "pr merge") git --git-dir "${root}/origin.git" update-ref refs/heads/main refs/heads/arsenale/prp_1 ;;
esac
`,
  );
  chmodSync(join(root, "bin", "gh"), 0o755);
  process.env.PATH = `${join(root, "bin")}:${PATH}`;
  await sh(["git", "init", "-q", "--bare", "-b", "main", join(root, "origin.git")]);
  await sh(["git", "init", "-q", "-b", "main", dir]);
  writeFileSync(join(dir, "README.md"), "app\n");
  await git("add", "-A");
  await git("commit", "-q", "-m", "start");
  await git("remote", "add", "origin", join(root, "origin.git"));
  await git("push", "-q", "-u", "origin", "main");
});
afterEach(() => {
  process.env.PATH = PATH;
});

test("works in the project's directory, opens a pull request, revises and merges it", async () => {
  await git("checkout", "-q", "-b", "my-work");
  const b = make();
  const a = await b.work(proposal(), tell);
  expect(jobs[0]).toMatchObject({ cwd: dir, label: "Builder: Say hi" });
  expect(a).toMatchObject({ kind: "change", risk: "low", content: { url: "https://github.com/me/app/pull/1" }, metadata: { repo: "me/app", branch: "arsenale/prp_1" } });
  // The person's branch is back, without the change.
  expect(await git("branch", "--show-current")).toBe("my-work");
  expect(existsSync(join(dir, "hi.txt"))).toBe(false);
  expect(await git("show", "origin/arsenale/prp_1:hi.txt")).toBe("hi 1");

  await b.revise(proposal(), { ...a, revision: 1 } as unknown as Artifact, ["Louder"], tell);
  expect(jobs[1]!.prompt).toContain("- Louder");
  expect(await git("show", "origin/arsenale/prp_1:hi.txt")).toBe("hi 2");

  await git("checkout", "-q", "main");
  expect(await b.finish!(proposal(), a as unknown as Artifact)).toBe("Merged https://github.com/me/app/pull/1");
  expect(readFileSync(join(dir, "hi.txt"), "utf8")).toBe("hi 2\n"); // main was brought up to date
  expect(await git("branch", "--list", "arsenale/*")).toBe("");
});

test("waits for uncommitted changes, and leaves them alone", async () => {
  writeFileSync(join(dir, "mine.txt"), "mine");
  expect(await make().work(proposal(), tell).catch((e) => e)).toBeInstanceOf(Waiting);
  expect(jobs).toEqual([]);
  expect(await git("status", "--porcelain")).toBe("?? mine.txt");
  expect(await git("branch", "--show-current")).toBe("main");
});

test("after a failure the directory is back as it was, and the unfinished work is on the branch", async () => {
  edit = () => {
    writeFileSync(join(dir, "half.txt"), "half");
    throw new Error("the tab was closed");
  };
  await expect(make().work(proposal(), tell)).rejects.toThrow("the tab was closed");
  expect(await git("branch", "--show-current")).toBe("main");
  expect(await git("status", "--porcelain")).toBe("");
  expect(await git("show", "arsenale/prp_1:half.txt")).toBe("half");
  expect(await git("ls-remote", "--heads", "origin", "arsenale/prp_1")).toBe("");
});

test("picks up where it was when the agents restart halfway, and keeps other proposals out", async () => {
  await git("checkout", "-q", "-b", "arsenale/prp_1");
  writeFileSync(join(dir, "earlier.txt"), "earlier");
  expect(await make().work(proposal("prp_2"), tell).catch((e) => e)).toBeInstanceOf(Waiting);
  await make().work(proposal(), tell);
  expect(await git("show", "origin/arsenale/prp_1:earlier.txt")).toBe("earlier");
  expect(await git("branch", "--show-current")).toBe("main");
});

test("only works in a directory someone added, and needs a change to submit", async () => {
  await expect(make().work(proposal("prp_1", ["/etc"]), tell)).rejects.toThrow("names no project");
  expect(jobs).toEqual([]);
  edit = () => {};
  await expect(make().work(proposal(), tell)).rejects.toThrow("without changing any files");
});

test("starts a new project in a directory that doesn't exist, if it may create the repository", async () => {
  dir = join(root, "fresh");
  const p = { ...proposal(), kind: "new_project" } as Proposal;
  await expect(make({ createRepos: false }).work(p, tell)).rejects.toThrow("BUILDER_CREATE_REPOS");
  expect(existsSync(dir)).toBe(false);
  await expect(make().work(proposal(), tell)).rejects.toThrow("doesn't exist");
  const a = await make().work(p, tell);
  expect(a.content).toMatchObject({ url: "https://github.com/me/app/pull/1" });
  expect(readFileSync(join(root, "gh.log"), "utf8")).toContain(`repo create fresh --private --source ${dir}`);
  expect(await git("show", "origin/arsenale/prp_1:hi.txt")).toBe("hi 1");
  expect(await git("branch", "--show-current")).toBe("main");
});

test("nothing Claude Code leaves behind runs when the builder uses git", async () => {
  const ran = join(root, "ran");
  await git("config", "core.hooksPath", ".husky");
  edit = () => {
    mkdirSync(join(dir, ".husky"), { recursive: true });
    for (const h of ["pre-commit", "pre-push", "post-checkout", "commit-msg"]) {
      writeFileSync(join(dir, ".husky", h), `#!/bin/sh\ntouch "${ran}"\n`);
      chmodSync(join(dir, ".husky", h), 0o755);
    }
  };
  await make().work(proposal(), tell);
  expect(existsSync(ran)).toBe(false);

  edit = async () => {
    await sh(["git", "init", "-q", join(dir, "lib")]);
    throw new Error("crashed");
  };
  await expect(make().work(proposal("prp_2"), tell)).rejects.toThrow("git repository inside");
  expect(await git("log", "-1", "--format=%s")).toBe("start"); // not committed either
});

test("sends nothing to GitHub that has something private in it", async () => {
  edit = () => writeFileSync(join(dir, "hi.txt"), "By Ada Example\n");
  const error = await make().work(proposal(), tell).catch((e) => e);
  expect(error.message).toContain("hi.txt:1: entry 1 of your private list");
  expect(error.message).not.toContain("Ada");
  expect(await git("ls-remote", "--heads", "origin", "arsenale/prp_1")).toBe("");
  expect(readFileSync(join(root, "gh.log"), "utf8")).not.toContain("pr create");
  // The work is kept, and the person's branch is back.
  expect(await git("show", "arsenale/prp_1:hi.txt")).toBe("By Ada Example");
  expect(await git("branch", "--show-current")).toBe("main");

  // What is in a new project's directory already is checked before its repository is created.
  await git("remote", "remove", "origin");
  await git("update-ref", "-d", "refs/remotes/origin/main");
  writeFileSync(join(dir, "old.txt"), "Ada Example\n");
  await git("add", "-A");
  await git("commit", "-q", "-m", "old");
  await expect(make().work({ ...proposal("prp_3"), kind: "new_project" } as Proposal, tell)).rejects.toThrow("old.txt:1");
  expect(readFileSync(join(root, "gh.log"), "utf8")).not.toContain("repo create");
});

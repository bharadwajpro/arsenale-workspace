/**
 * The builder: turns `improvement` and `new_project` proposals into GitHub pull requests.
 *
 * It clones the repository the proposal names (`systems: ["owner/name"]`), lets Claude Code make
 * the change in that clone, commits and pushes a branch, and opens a pull request. The pull
 * request is the artifact people review. A rejection's comments go back to Claude Code on the
 * same branch; an approval merges the pull request.
 *
 * Needs `git`, `gh` (signed in) and `claude` (Claude Code, signed in) on the PATH.
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Artifact, Proposal } from "@arsenale/spec";
import type { ArtifactInput } from "./arsenale";
import type { Worker } from "./runner";

export type BuilderOptions = {
  /** Where clones live. */
  workdir?: string;
  /** Model for Claude Code; unset uses Claude Code's default. */
  model?: string;
  /** Create a private repository for a new project when it doesn't exist. Off by default. */
  createRepos?: boolean;
  /** Merge the pull request when its artifact is approved. On by default. */
  mergeOnApproval?: boolean;
};

const REPO = /^[\w.-]+\/[\w.-]+$/;

async function sh(cmd: string[], opts: { cwd?: string; input?: string; timeoutMs?: number } = {}) {
  // Claude Code runs shell commands in other people's code: keep it away from the workspace token.
  const { ARSENALE_TOKEN: _, ...env } = process.env;
  const proc = Bun.spawn(cmd, { cwd: opts.cwd, env, stdin: opts.input === undefined ? "ignore" : new TextEncoder().encode(opts.input), stdout: "pipe", stderr: "pipe" });
  const timer = opts.timeoutMs ? setTimeout(() => proc.kill(), opts.timeoutMs) : undefined;
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  if (code !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")} failed (exit ${code}): ${(stderr || stdout).trim().slice(-2000)}`);
  return stdout.trim();
}

export function builder(opts: BuilderOptions = {}): Worker {
  const root = opts.workdir ?? join(homedir(), ".arsenale", "agents", "builder");
  const mergeOnApproval = opts.mergeOnApproval ?? true;

  const repoOf = (p: Proposal) => {
    const repo = p.systems.find((s) => REPO.test(s));
    if (!repo) throw new Error(`the proposal names no GitHub repository; add one in owner/name form (systems: ${JSON.stringify(p.systems)})`);
    return repo;
  };
  const branchOf = (p: Proposal) => `arsenale/${p.id}`;

  async function ensureRepo(p: Proposal, repo: string) {
    const exists = await sh(["gh", "repo", "view", repo, "--json", "name"]).then(
      () => true,
      () => false,
    );
    if (exists) return;
    if (p.kind !== "new_project" || !opts.createRepos) {
      throw new Error(`repository ${repo} was not found, or this machine's gh account can't see it${p.kind === "new_project" ? " (set BUILDER_CREATE_REPOS=true to let the builder create it)" : ""}`);
    }
    await sh(["gh", "repo", "create", repo, "--private", "--add-readme", "--description", p.title.slice(0, 300)]);
  }

  /** A fresh clone on the proposal's branch (created, or checked out if it already exists). */
  async function checkout(p: Proposal, repo: string) {
    const dir = join(root, p.id);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    await sh(["gh", "repo", "clone", repo, dir, "--", "--quiet"]);
    const branch = branchOf(p);
    const remote = await sh(["git", "ls-remote", "--heads", "origin", branch], { cwd: dir });
    if (remote) await sh(["git", "checkout", "-q", "-b", branch, "--track", `origin/${branch}`], { cwd: dir });
    else await sh(["git", "checkout", "-q", "-b", branch], { cwd: dir });
    return { dir, branch };
  }

  /** Let Claude Code make the change. Returns its closing summary. */
  async function claude(dir: string, prompt: string) {
    const args = [
      "claude",
      "-p",
      "--output-format",
      "json",
      "--permission-mode",
      "acceptEdits",
      "--allowedTools",
      "Bash",
      "Read",
      "Edit",
      "Write",
      "Glob",
      "Grep",
      "--disallowedTools",
      "Bash(git push:*)",
      "Bash(git commit:*)",
      "Bash(gh:*)",
      ...(opts.model ? ["--model", opts.model] : []),
    ];
    const out = await sh(args, { cwd: dir, input: prompt, timeoutMs: 45 * 60_000 });
    let result: { is_error?: boolean; result?: string; subtype?: string };
    try {
      result = JSON.parse(out);
    } catch {
      throw new Error(`unexpected output from Claude Code: ${out.slice(0, 500)}`);
    }
    if (result.is_error || result.subtype !== "success") throw new Error(`Claude Code did not finish: ${result.subtype ?? "error"} ${result.result ?? ""}`.trim());
    return (result.result ?? "").trim();
  }

  /** Commit everything and push. Returns the lines changed. */
  async function commitAndPush(dir: string, branch: string, message: string) {
    await sh(["git", "add", "-A"], { cwd: dir });
    const staged = await sh(["git", "diff", "--cached", "--shortstat"], { cwd: dir });
    if (!staged) throw new Error("Claude Code finished without changing any files");
    await sh(["git", "-c", "user.name=Arsenale Builder", "-c", "user.email=builder@arsenale.invalid", "commit", "-q", "-m", message], { cwd: dir });
    await sh(["git", "push", "-q", "-u", "origin", branch], { cwd: dir });
    const nums = [...staged.matchAll(/(\d+) (insertion|deletion)/g)].reduce((n, m) => n + Number(m[1]), 0);
    return { stat: staged, lines: nums };
  }

  const riskOf = (lines: number) => (lines <= 60 ? "low" : lines <= 400 ? "medium" : "high");

  const task = (p: Proposal) =>
    `You are working in a clone of a GitHub repository, on a branch for this request:

# ${p.title}

${p.body.trim() || "(No further details were given.)"}

Make the change. Follow the conventions already in the repository. Run its tests, linters or build if it has them, and fix what you break. ${p.kind === "new_project" ? "This is a new project: set it up with a README that explains what it is and how to run it." : ""}

Do not commit, push or open a pull request: that happens after you finish.

When you are done, reply with a short summary for the reviewer, in markdown: what you changed and why, how you checked it, and anything they should look at closely.`;

  return {
    id: "builder",
    name: "Builder",
    description: "Turns improvements and new projects into GitHub pull requests (Claude Code in a clone of the repository).",
    handles: ["improvement", "new_project"],

    async work(p) {
      const repo = repoOf(p);
      await ensureRepo(p, repo);
      const { dir, branch } = await checkout(p, repo);
      const summary = await claude(dir, task(p));
      const { stat, lines } = await commitAndPush(dir, branch, `${p.title}\n\nArsenale proposal ${p.id}`);
      const base = await sh(["gh", "repo", "view", repo, "--json", "defaultBranchRef", "-q", ".defaultBranchRef.name"]);
      const body = `${summary}\n\n---\n\nOpened by the Arsenale builder for proposal \`${p.id}\`. Approve or request changes in Arsenale Workspace: an approval there merges this pull request.`;
      const url = await sh(["gh", "pr", "create", "--repo", repo, "--head", branch, "--base", base, "--title", p.title.slice(0, 250), "--body-file", "-"], { cwd: dir, input: body });
      return {
        kind: "change",
        title: p.title,
        summary: summary.slice(0, 5000),
        content: { format: "link", url: url.split("\n").pop()!, mediaType: "application/vnd.github.pull-request" },
        risk: riskOf(lines),
        recommendation: mergeOnApproval ? "Approving merges this pull request." : "Approving marks it ready; merge it on GitHub.",
        metadata: { repo, branch, diff: stat },
      } satisfies ArtifactInput;
    },

    async revise(p: Proposal, rejected: Artifact, feedback: string[]) {
      const repo = repoOf(p);
      const { dir, branch } = await checkout(p, repo);
      const prompt = `${task(p)}

---

You already made a first version of this change on this branch, and the reviewer asked for changes:

${feedback.map((f) => `- ${f}`).join("\n") || "- (no comment given)"}

Address every point. Reply with a summary of what you changed in response.`;
      const summary = await claude(dir, prompt);
      const { stat, lines } = await commitAndPush(dir, branch, `Address review: ${p.title}\n\nArsenale proposal ${p.id}, revision ${rejected.revision + 1}`);
      const url = rejected.content.format === "link" ? rejected.content.url : await sh(["gh", "pr", "view", branch, "--repo", repo, "--json", "url", "-q", ".url"]);
      await sh(["gh", "pr", "comment", url, "--body-file", "-"], { input: `**Revision ${rejected.revision + 1}**\n\n${summary}` });
      return {
        kind: "change",
        title: p.title,
        summary: summary.slice(0, 5000),
        content: { format: "link", url, mediaType: "application/vnd.github.pull-request" },
        risk: riskOf(lines),
        recommendation: mergeOnApproval ? "Approving merges this pull request." : "Approving marks it ready; merge it on GitHub.",
        metadata: { repo, branch, diff: stat },
      } satisfies ArtifactInput;
    },

    async finish(p, approved) {
      if (approved.content.format !== "link") return undefined;
      const url = approved.content.url;
      if (!mergeOnApproval) return `Approved: ${url}`;
      const state = await sh(["gh", "pr", "view", url, "--json", "state", "-q", ".state"]);
      if (state === "OPEN") await sh(["gh", "pr", "merge", url, "--squash", "--delete-branch"]);
      else if (state !== "MERGED") throw new Error(`the pull request is ${state.toLowerCase()}, so it can't be merged: ${url}`);
      const dir = join(root, p.id);
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
      return `Merged ${url}`;
    },
  };
}

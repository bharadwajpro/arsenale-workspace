/**
 * The builder: turns `improvement` and `new_project` proposals into GitHub pull requests.
 *
 * It works in the project's own directory: it switches to a branch there, lets Claude Code make the
 * change in a Rex tab, commits, pushes, opens a pull request, and switches back to the branch that
 * was checked out. It never starts on top of uncommitted changes. The pull request is the artifact
 * people review. A rejection's comments go back to Claude Code on the same branch; an approval
 * merges the pull request.
 *
 * Nothing is pushed or written on GitHub before it has been checked for secrets and personal
 * information (see sweep.ts).
 *
 * Claude Code is confined to the directory (see confine.ts). The git commands here are not, so they
 * don't run the repository's hooks, which Claude Code may have changed.
 *
 * Needs `git`, `gh` (signed in), `claude` (Claude Code, signed in) and `rex` on the PATH.
 */
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import type { Artifact, Proposal } from "@arsenale/spec";
import type { ArtifactInput } from "./arsenale";
import { projectOf, readProjects, type Project } from "./projects";
import { Waiting, type Tell, type Worker } from "./runner";
import { sh } from "./sh";
import { sweep, withoutPaths } from "./sweep";
import type { Terminal } from "./terminal";

export type BuilderOptions = {
  terminal: Terminal;
  projects?: () => Project[];
  /** Model for Claude Code; unset uses Claude Code's default. */
  model?: string;
  /** Create a private repository for a new project whose directory has none. On by default. */
  createRepos?: boolean;
  /** Merge the pull request when its artifact is approved. On by default. */
  mergeOnApproval?: boolean;
  /** What must never reach GitHub, besides what sweep.ts knows by itself. Unset reads the person's list. */
  private?: string[];
};

const PREFIX = "arsenale/";

/** The directory is in a state where running git could run something Claude Code put there. */
class Unsafe extends Error {}

// The sandbox stops these too; being told no right away saves Claude Code from trying.
const DENY = ["push", "commit", "checkout", "switch", "stash", "reset", "clean"].map((c) => `Bash(git ${c}:*)`).concat("Bash(gh:*)");

export function builder(opts: BuilderOptions): Worker {
  const mergeOnApproval = opts.mergeOnApproval ?? true;
  const createRepos = opts.createRepos ?? true;
  const projects = opts.projects ?? readProjects;
  const gitIn = (dir: string) => (...args: string[]) => sh(["git", "-c", "core.hooksPath=/dev/null", ...args], { cwd: dir });
  const branchOf = (p: Proposal) => `${PREFIX}${p.id}`;

  const directoryOf = (p: Proposal) => {
    const project = projectOf(p, projects());
    if (!project) throw new Error(`the proposal names no project this workspace knows (${p.systems.join(", ") || "none given"}). Add it under Projects, with its directory`);
    if (!existsSync(project.directory)) {
      if (p.kind !== "new_project") throw new Error(`the directory of ${project.name} doesn't exist on this machine: ${project.directory}. A "New project" proposal creates it`);
      if (!createRepos) throw new Error("starting a new project needs a new GitHub repository, and BUILDER_CREATE_REPOS=false stops the builder from creating one");
      mkdirSync(project.directory, { recursive: true });
    }
    return project.directory;
  };

  /** The directory's GitHub repository, created first if it's a new project and that is allowed. */
  async function ensureRepo(p: Proposal, dir: string) {
    const git = gitIn(dir);
    const has = (...args: string[]) => git(...args).then(
      () => true,
      () => false,
    );
    if (!(await has("remote", "get-url", "origin"))) {
      if (p.kind !== "new_project" || !createRepos) {
        throw new Error(`${dir} has no git repository with a GitHub remote named origin${p.kind === "new_project" ? " (BUILDER_CREATE_REPOS=false stops the builder from creating one)" : ""}`);
      }
      if (!(await has("rev-parse", "--git-dir"))) await git("init", "-q", "-b", "main");
      if (!(await has("rev-parse", "HEAD"))) await git("-c", "user.name=Arsenale Builder", "-c", "user.email=builder@arsenale.invalid", "commit", "-q", "--allow-empty", "-m", "Start the project");
      await sweep(git, { "the proposal's title": p.title, "the directory's name": basename(dir) }, opts);
      await sh(["gh", "repo", "create", basename(dir), "--private", "--source", dir, "--remote", "origin", "--push", "--description", p.title.slice(0, 300)]);
    }
    const repo = JSON.parse(await sh(["gh", "repo", "view", "--json", "nameWithOwner,defaultBranchRef"], { cwd: dir })) as { nameWithOwner: string; defaultBranchRef: { name: string } };
    return { repo: repo.nameWithOwner, base: repo.defaultBranchRef.name };
  }

  type Checkout = { dir: string; branch: string; repo: string; base: string; git: (...args: string[]) => Promise<string> };

  /** Do something on the proposal's branch in the project's directory, and put the directory back afterwards. */
  async function onBranch<T>(p: Proposal, fn: (c: Checkout) => Promise<T>): Promise<T> {
    const dir = directoryOf(p);
    const { repo, base } = await ensureRepo(p, dir);
    const branch = branchOf(p);
    const git = gitIn(dir);
    const current = () => git("symbolic-ref", "-q", "--short", "HEAD").catch(() => git("rev-parse", "HEAD"));
    const returnKey = `branch.${branch}.arsenaleReturn`;

    const was = await current();
    // Already there: the agents were restarted halfway, and what has changed is this proposal's work.
    if (was !== branch) {
      if (was.startsWith(PREFIX)) throw new Waiting(`${dir} is on ${was}, the branch of another proposal. Switch it back to your own branch.`);
      if (await git("status", "--porcelain")) throw new Waiting(`${dir} has uncommitted changes. Commit or stash them.`);
      await git("fetch", "-q", "origin");
      if (await git("branch", "--list", branch)) await git("checkout", "-q", branch);
      else if (await git("ls-remote", "--heads", "origin", branch)) await git("checkout", "-q", "-b", branch, "--track", `origin/${branch}`);
      else await git("checkout", "-q", "--no-track", "-b", branch, `origin/${base}`);
      await git("config", returnKey, was);
    }

    let safe = true;
    try {
      return await fn({ dir, branch, repo, base, git });
    } catch (e) {
      safe = !(e instanceof Unsafe);
      throw e;
    } finally {
      if (safe && (await current()) === branch) {
        // Only after a failure is anything left. Keep it on the branch rather than in the person's way.
        if (await git("status", "--porcelain")) await commit(git, `Unfinished: ${p.title}`, "--no-verify");
        await git("checkout", "-q", await git("config", returnKey).catch(() => base));
      }
    }
  }

  const commit = async (git: Checkout["git"], message: string, ...flags: string[]) => {
    await git("add", "-A");
    await git("-c", "user.name=Arsenale Builder", "-c", "user.email=builder@arsenale.invalid", "commit", "-q", ...flags, "-m", message);
  };

  /** Git repositories inside the directory. Git runs commands that their configuration names, even from outside them. */
  const nested = async (dir: string) => sh(["find", dir, "-mindepth", "2", "-name", ".git", "-printf", "%p %y %T@\\n"]);

  /** Let Claude Code make the change in a tab. Returns its closing summary. */
  async function claude(p: Proposal, revision: number, dir: string, prompt: string, tell: Tell) {
    const before = await nested(dir);
    const check = async () => {
      if ((await nested(dir)) !== before) throw new Unsafe(`Claude Code added or changed a git repository inside ${dir}. The directory was left as it is, on the branch ${branchOf(p)}: look for the .git in a subdirectory and remove it`);
    };
    const summary = await opts.terminal.run({
      id: `${p.id}-r${revision}`,
      label: `Builder: ${p.title.slice(0, 60)}${revision > 1 ? ` (revision ${revision})` : ""}`,
      cwd: dir,
      prompt,
      allow: ["Bash", `Edit(/${dir}/**)`, "WebSearch", "WebFetch"],
      deny: [...DENY, `Edit(/${dir}/.git/**)`, `Edit(/${dir}/.claude/**)`],
      model: opts.model,
      onAttention: tell,
    }).catch(async (e) => {
      await check();
      throw e;
    });
    await check();
    return summary;
  }

  /** Commit everything and push, unless the commits or the summary have something private in them. Returns the lines changed. */
  async function commitAndPush({ git, dir, branch, base }: Checkout, message: string, summary: string) {
    if ((await git("symbolic-ref", "-q", "--short", "HEAD").catch(() => "")) !== branch) throw new Error(`the directory was switched away from ${branch} while Claude Code was working`);
    if (await git("status", "--porcelain")) await commit(git, message);
    const pushed = (await git("ls-remote", "--heads", "origin", branch)) ? `origin/${branch}` : `origin/${base}`;
    const stat = await git("diff", "--shortstat", `${pushed}..HEAD`);
    if (!stat) throw new Error("Claude Code finished without changing any files");
    await sweep(git, { "the summary for the pull request": summary }, opts).catch((e: Error) => {
      throw new Error(`${e.message}\n\nThe work is on the branch ${branch} in ${dir}. To use it, take these out of its commits there (a new commit on top still publishes the old ones), or check that they are harmless, and push it yourself.`);
    });
    await git("push", "-q", "-u", "origin", branch);
    const lines = [...stat.matchAll(/(\d+) (insertion|deletion)/g)].reduce((n, m) => n + Number(m[1]), 0);
    return { stat, lines };
  }

  const riskOf = (lines: number) => (lines <= 60 ? "low" : lines <= 400 ? "medium" : "high");

  const artifact = (p: Proposal, c: Checkout, url: string, summary: string, { stat, lines }: { stat: string; lines: number }): ArtifactInput => ({
    kind: "change",
    title: p.title,
    summary: summary.slice(0, 5000),
    content: { format: "link", url, mediaType: "application/vnd.github.pull-request" },
    risk: riskOf(lines),
    recommendation: mergeOnApproval ? "Approving merges this pull request." : "Approving marks it ready; merge it on GitHub.",
    metadata: { repo: c.repo, branch: c.branch, diff: stat },
  });

  const task = (p: Proposal) =>
    `You are working in a project's directory, on a git branch made for this request:

# ${p.title}

${p.body.trim() || "(No further details were given.)"}

Make the change. Follow the conventions already in the repository. Run its tests, linters or build if it has them, and fix what you break. ${p.kind === "new_project" ? "This is a new project: set it up with a README that explains what it is and how to run it." : ""}

It will be published on GitHub. Before you finish, go through everything you changed and fix any security problem you find. Leave out secrets and personal information, such as real names, email addresses and paths in someone's home directory, in the files and in your summary. Use made-up values in tests and examples.

Do not commit, push, switch branches or open a pull request: that happens after you finish. Nobody may be watching, so decide for yourself rather than asking.

When you are done, reply with a short summary for the reviewer, in markdown: what you changed and why, how you checked it, and anything they should look at closely.`;

  return {
    id: "builder",
    name: "Builder",
    description: "Turns improvements and new projects into GitHub pull requests (Claude Code in the project's directory, in a Rex tab).",
    handles: ["improvement", "new_project"],

    work: (p, tell) =>
      onBranch(p, async (c) => {
        const summary = withoutPaths(await claude(p, 1, c.dir, task(p), tell), c.dir);
        const change = await commitAndPush(c, `${p.title}\n\nArsenale proposal ${p.id}`, summary);
        const body = `${summary}\n\n---\n\nOpened by the Arsenale builder for proposal \`${p.id}\`. Approve or request changes in Arsenale Workspace${mergeOnApproval ? ": an approval there merges this pull request" : ""}.`;
        const url = await sh(["gh", "pr", "create", "--repo", c.repo, "--head", c.branch, "--base", c.base, "--title", p.title.slice(0, 250), "--body-file", "-"], { cwd: c.dir, input: body });
        return artifact(p, c, url.split("\n").pop()!, summary, change);
      }),

    revise: (p: Proposal, rejected: Artifact, feedback: string[], tell) =>
      onBranch(p, async (c) => {
        const revision = rejected.revision + 1;
        const prompt = `${task(p)}

---

You already made a first version of this change on this branch, and the reviewer asked for changes:

${feedback.map((f) => `- ${f}`).join("\n") || "- (no comment given)"}

Address every point. Reply with a summary of what you changed in response.`;
        const summary = withoutPaths(await claude(p, revision, c.dir, prompt, tell), c.dir);
        const change = await commitAndPush(c, `Address review: ${p.title}\n\nArsenale proposal ${p.id}, revision ${revision}`, summary);
        const url = rejected.content.format === "link" ? rejected.content.url : await sh(["gh", "pr", "view", c.branch, "--repo", c.repo, "--json", "url", "-q", ".url"]);
        await sh(["gh", "pr", "comment", url, "--body-file", "-"], { input: `**Revision ${revision}**\n\n${summary}` });
        return artifact(p, c, url, summary, change);
      }),

    async finish(p, approved) {
      if (approved.content.format !== "link") return undefined;
      const url = approved.content.url;
      opts.terminal.forget(`${p.id}-`);
      if (!mergeOnApproval) return `Approved: ${url}`;
      const pr = JSON.parse(await sh(["gh", "pr", "view", url, "--json", "state,baseRefName"])) as { state: string; baseRefName: string };
      // From outside any repository, so that gh only touches GitHub.
      if (pr.state === "OPEN") await sh(["gh", "pr", "merge", url, "--squash", "--delete-branch"], { cwd: homedir() });
      else if (pr.state !== "MERGED") throw new Error(`the pull request is ${pr.state.toLowerCase()}, so it can't be merged: ${url}`);
      await tidy(p, pr.baseRefName).catch(() => {}); // it is merged; this is a courtesy
      return `Merged ${url}`;
    },
  };

  /** After a merge: drop the local branch, and bring the base branch up to date if it's checked out and clean. */
  async function tidy(p: Proposal, base: string) {
    const dir = directoryOf(p);
    const git = gitIn(dir);
    const current = await git("symbolic-ref", "-q", "--short", "HEAD").catch(() => "");
    if (current === branchOf(p)) return;
    await git("branch", "-D", branchOf(p)).catch(() => {});
    if (current === base && !(await git("status", "--porcelain"))) await git("pull", "-q", "--ff-only", "origin", base);
  }
}

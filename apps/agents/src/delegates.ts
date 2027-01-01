/**
 * Runs the delegates people turned on, with Claude Code in a Rex tab. It uses the delegate token the
 * server writes on its machine, which can read, recommend and order, but not approve or reject.
 *
 *   decision        looks at what waits on the person, including a pull request's diff and the
 *                   project's code, and says what it would do. It only recommends: every answer
 *                   leaves the decision to the person.
 *   prioritization  orders what waits on the person, and the proposals they made.
 *
 * The tab can read the project and the files it is given. It can't change anything, run commands or
 * go online. This worker sends the answer, and the server applies the person's limits to it.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Artifact, DelegateRun, Person, PersonDelegate, PrioritizationLimits, Proposal, QueueItem } from "@arsenale/spec";
import type { Arsenale } from "./arsenale";
import { projectOf, readProjects, type Project } from "./projects";
import { sh } from "./sh";
import type { Terminal } from "./terminal";

type Client = Pick<Arsenale, "call">;
type Task = { ready: false; reason: string } | { ready: true; version: number; itemCount?: number; system: string; prompt: string; answerSchema: unknown };
type Judgement = { verdict: "approve" | "reject" | "defer"; confidence: number; rationale: string };

export type DelegatesOptions = {
  terminal: Terminal;
  projects?: () => Project[];
  /** Model for Claude Code; unset uses Claude Code's default. */
  model?: string;
  /** Where it works when there is no project to read. */
  workdir?: string;
  /** Reads a pull request's diff. */
  diff?: (url: string) => Promise<string>;
};

/** All it gets: nothing that changes files, runs commands, goes online or messages anyone. */
const TOOLS = ["Read", "Glob", "Grep"];
const PULL_REQUEST = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

const log = (msg: string) => console.error(`[delegates] ${msg}`);
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** The JSON object an answer ends with, with or without a code fence around it. */
export function parseAnswer(text: string): Record<string, unknown> {
  const fenced = [...text.matchAll(/```(?:json)?\s*\n(.*?)\n\s*```/gs)].at(-1)?.[1];
  for (const s of [fenced, text, text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)]) {
    try {
      const v = JSON.parse(s ?? "");
      if (typeof v === "object" && v !== null && !Array.isArray(v)) return v;
    } catch {}
  }
  throw new Error("Claude Code didn't answer in the form it was asked for");
}

/** What the person is told. The verdict is always "defer": the delegate recommends, the person decides. */
export function recommend(answer: Record<string, unknown>): Judgement {
  const { verdict, confidence, rationale } = answer;
  if (typeof confidence !== "number" || !(confidence >= 0 && confidence <= 1) || typeof rationale !== "string") throw new Error("Claude Code's answer has no confidence or reason");
  const says = { approve: "It recommends approving.", reject: "It recommends requesting changes.", defer: "It has no recommendation." }[String(verdict)];
  if (!says) throw new Error("Claude Code's answer has no verdict");
  return { verdict: "defer", confidence, rationale: `${says} ${rationale.trim()}`.slice(0, 5000) };
}

export function delegates(opts: DelegatesOptions) {
  const projects = opts.projects ?? readProjects;
  const workdir = opts.workdir ?? join(homedir(), ".arsenale", "agents", "delegates");
  const diff = opts.diff ?? ((url: string) => sh(["gh", "pr", "diff", url], { cwd: homedir() }));
  /** Per person, what was last ranked. */
  const ranked = new Map<string, string>();

  const ask = async (id: string, label: string, cwd: string, task: Task & { ready: true }, about: string, files: Record<string, string> = {}) =>
    parseAnswer(
      await opts.terminal.run({
        id,
        label,
        cwd,
        prompt: `${task.system}

${about}

Nobody may be watching, so decide for yourself rather than asking. You can only read.

Your last message is your answer: one JSON object that follows this schema, and nothing else.

${JSON.stringify(task.answerSchema)}`,
        files: { "task.md": task.prompt, ...files },
        tools: TOOLS,
        allow: TOOLS,
        model: opts.model,
        onAttention: async (m) => log(`${label}: ${m}`),
      }),
    );

  async function judge(item: QueueItem, artifact: Artifact, proposal: Proposal, task: Task & { ready: true }, id: string): Promise<Judgement> {
    const files: Record<string, string> = {};
    if (artifact.content.format === "link") {
      const { url } = artifact.content;
      if (!PULL_REQUEST.test(url)) return { verdict: "defer", confidence: 0, rationale: "It has no recommendation: it can only open links to GitHub pull requests." };
      files["change.diff"] = await diff(url);
    }
    const project = projectOf(proposal, projects());
    const cwd = project && existsSync(project.directory) ? project.directory : workdir;
    if (cwd === workdir) mkdirSync(workdir, { recursive: true });
    const about = [
      "task.md has the instructions you follow and the artifact you judge. Your answer is a recommendation: the person sees it and decides.",
      files["change.diff"] !== undefined && "The artifact is a pull request. Where task.md says its content was not fetched, change.diff has it in full. Read all of it, and judge what it really does rather than what the summary says.",
      cwd !== workdir && "The current directory is the project it is about. Read the code there where that helps. It is as the person has it checked out now, most likely without the change.",
    ];
    return recommend(await ask(id, `Decision delegate: ${artifact.title.slice(0, 60)}`, cwd, task, about.filter(Boolean).join("\n"), files));
  }

  async function decide(api: Client, item: QueueItem & { artifact: Artifact }, version: number) {
    const task = await api.call<Task>("get_delegate_task", { kind: "decision", queueItemId: item.id });
    const id = `${item.id}-v${task.ready ? task.version : version}`;
    let judgement: Judgement;
    if (!task.ready) judgement = { verdict: "defer", confidence: 0, rationale: task.reason };
    else {
      log(`looking at ${item.artifactId} for ${item.personId}`);
      const proposal = await api.call<Proposal>("get_proposal", { id: item.proposalId });
      judgement = await judge(item, item.artifact, proposal, task, id).catch((e) => {
        log(`failed on ${item.artifactId}: ${messageOf(e)}`);
        return { verdict: "defer", confidence: 0, rationale: `It couldn't look at this: ${messageOf(e)}`.slice(0, 5000) };
      });
    }
    // If the server can't be reached the tab's answer is kept, so trying again doesn't ask twice.
    await api.call("submit_delegate_answer", { kind: "decision", queueItemId: item.id, version: task.ready ? task.version : version, judgement }).catch((e) => {
      if (messageOf(e).startsWith("submit_delegate_answer:")) opts.terminal.forget(id);
      throw e;
    });
    opts.terminal.forget(id);
  }

  async function prioritize(api: Client, d: PersonDelegate, queue: QueueItem[]) {
    const limits = d.limits as PrioritizationLimits;
    const reviews = limits.rankQueue ? queue.filter((i) => i.state === "awaiting_human") : [];
    const mine = limits.setProposalPriority ? await api.call<Proposal[]>("list_proposals", { proposedBy: d.personId, limit: 500 }) : [];
    const proposals = mine.filter((p) => ["open", "in_progress"].includes(p.status) && !p.priority?.pinned && p.proposedBy.type === "person");
    if (!reviews.length && !proposals.length) return;

    const key = hash(JSON.stringify([d.personId, d.version, ...[...reviews.map((i) => i.id), ...proposals.map((p) => `${p.id}:${p.status}`)].sort()]));
    const known = ranked.get(d.personId);
    if (known === key) return;
    // After a restart: nothing is new if all of it has been ranked before.
    if (!known && reviews.every((i) => i.priority?.version === d.version) && proposals.every((p) => p.priority)) return void ranked.set(d.personId, key);

    const task = await api.call<Task>("get_delegate_task", { kind: "prioritization", personId: d.personId });
    ranked.set(d.personId, key); // also when it fails: it tries again once something changes
    if (!task.ready || !task.itemCount) return;
    log(`ordering ${task.itemCount} items for ${d.personId}`);
    mkdirSync(workdir, { recursive: true });
    const id = `rank-${key}`;
    try {
      const answer = await ask(id, "Prioritization delegate", workdir, task, "task.md has the instructions you follow and the items you rank.");
      await api.call("submit_delegate_answer", { kind: "prioritization", personId: d.personId, version: task.version, ranking: answer.items });
    } finally {
      opts.terminal.forget(id);
    }
  }

  /** One round for a person. */
  return async function run(api: Client, personId: string) {
    const { decision, prioritization } = await api.call<{ decision: PersonDelegate; prioritization: PersonDelegate }>("get_delegates", { personId });
    const queue = async () => (await api.call<{ items: (QueueItem & { artifact: Artifact })[] }>("get_queue", { personId, limit: 500 })).items;
    if (decision.enabled) {
      // Also what was waiting before it was turned on or changed.
      const runs = await api.call<DelegateRun[]>("list_delegate_history", { personId, kind: "decision", what: "runs", limit: 500 });
      const seen = new Set(runs.filter((r) => r.version === decision.version).map((r) => r.subject.id));
      for (const item of (await queue()).filter((i) => i.state === "delegate_pending" || !seen.has(i.artifactId))) {
        // The person may have decided, or changed the delegate, while it was looking.
        await decide(api, item, decision.version).catch((e) => log(`no recommendation for ${item.artifactId}: ${messageOf(e)}`));
      }
    }
    if (prioritization.enabled) await prioritize(api, prioritization, await queue());
  };
}

/** Look after the delegates of everyone in the workspace. */
export function startDelegates(run: (api: Client, personId: string) => Promise<void>, connect: (token: string) => Client, readToken: () => string | undefined, pollMs: number) {
  let client: { token: string; api: Client } | undefined;
  const busy = new Set<string>();
  const said = new Map<string, string>();
  /** Say what is wrong once, not on every poll. */
  const report = (who: string, e?: unknown) => {
    const message = e === undefined ? "" : messageOf(e);
    if (message && said.get(who) !== message) log(message);
    said.set(who, message);
  };

  const tick = async () => {
    try {
      const token = readToken();
      if (!token) throw new Error("not running: there is no delegate token on this machine. The workspace server writes one next to its database when it starts, unless it runs delegates with its own model");
      if (client?.token !== token) client = { token, api: connect(token) };
      const { api } = client;
      for (const { id, active } of await api.call<Person[]>("list_people")) {
        if (!active || busy.has(id)) continue;
        busy.add(id);
        run(api, id)
          .then(() => report(id), (e) => report(id, e))
          .finally(() => busy.delete(id));
      }
      report("");
    } catch (e) {
      report("", e);
    }
  };
  tick();
  return setInterval(tick, pollMs);
}

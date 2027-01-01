/**
 * The loop every agent here runs. It only reads and writes Arsenale records, so state survives
 * restarts: the workspace, not the agent, knows what is open, rejected or approved.
 *
 *   open proposal it handles      → claim it, do the work, submit an artifact
 *   its artifact was rejected     → revise with the reviewers' comments, submit a new revision
 *   its artifact was approved     → finish (e.g. merge), complete the proposal
 *   claimed but nothing submitted → (after a crash) do the work again
 *   it can't start yet (Waiting)  → say so once, and try again on every poll
 */
import type { Artifact, Proposal } from "@arsenale/spec";
import type { AgentApi, ArtifactInput } from "./arsenale";

/** Thrown when work can't start until a person does something. It starts by itself once they have. */
export class Waiting extends Error {}

/** Tell people that the agent needs them while it works. */
export type Tell = (message: string) => Promise<void>;

export interface Worker {
  id: string;
  name: string;
  description: string;
  handles: string[];
  /** Do the work for a proposal. */
  work(p: Proposal, tell: Tell): Promise<ArtifactInput>;
  /** Revise a rejected artifact, given what reviewers asked for. */
  revise(p: Proposal, rejected: Artifact, feedback: string[], tell: Tell): Promise<ArtifactInput>;
  /** Finish after approval. Returns the reason recorded when the proposal is completed. */
  finish?(p: Proposal, approved: Artifact): Promise<string | undefined>;
}

const log = (who: string, msg: string) => console.error(`[${who}] ${msg}`);

export function startWorker(worker: Worker, api: AgentApi, pollMs: number) {
  let busy = false;
  // Proposals this process gave up on, so one failure doesn't loop.
  const failed = new Set<string>();

  // What people were already told, so polling doesn't repeat it.
  const told = new Set<string>();

  /** Tell people something with a note. Notes are approved by policy, so they block no one. */
  const tell = async (p: Proposal, message: string) => {
    if (told.has(`${p.id} ${message}`)) return;
    told.add(`${p.id} ${message}`);
    log(worker.id, `waiting on ${p.id}: ${message}`);
    try {
      const { artifacts } = await api.proposal(p.id);
      if (artifacts.some((a) => a.metadata?.waiting && a.summary === message.slice(0, 4000))) return; // before a restart
      await api.submit(p.id, { kind: "note", title: `${worker.name} is waiting for you`, summary: message.slice(0, 4000), content: { format: "markdown", body: `${message}

${worker.name} goes on by itself after that.` }, risk: "low", metadata: { waiting: true } });
    } catch (e) {
      log(worker.id, `could not say what it is waiting for: ${e}`);
    }
  };

  const fail = async (p: Proposal, step: string, e: unknown) => {
    if (e instanceof Waiting) return tell(p, e.message);
    failed.add(p.id);
    const message = e instanceof Error ? e.message : String(e);
    log(worker.id, `${step} failed on ${p.id}: ${message}`);
    // A note is informational (approved by policy), so it reaches people without blocking anyone.
    await api
      .submit(p.id, {
        kind: "note",
        title: `${worker.name} couldn't ${step}`,
        summary: message.slice(0, 4000),
        content: { format: "markdown", body: `${worker.name} stopped while trying to ${step}:\n\n\`\`\`\n${message.slice(0, 20000)}\n\`\`\`\n\nWithdraw the proposal, or fix the cause and propose it again.` },
        risk: "low",
      })
      .catch((err) => log(worker.id, `could not report the failure: ${err}`));
  };

  const step = async () => {
    // 1. Work already claimed: revisions, approvals, interrupted work.
    for (const p of await api.proposals({ status: "in_progress", claimedBy: worker.id })) {
      if (failed.has(p.id)) continue;
      const { artifacts } = await api.proposal(p.id);
      const work = artifacts.filter((a) => a.kind !== "note" && a.status !== "withdrawn");
      if (artifacts.every((a) => a.metadata?.waiting)) {
        if (![...told].some((t) => t.startsWith(p.id))) log(worker.id, `resuming ${p.id}: ${p.title}`);
        if (await submitWork(p)) return;
        continue;
      }
      const latest = work.sort((a, b) => b.revision - a.revision || b.createdAt.localeCompare(a.createdAt))[0];
      if (!latest) continue;
      if (latest.status === "rejected") {
        const full = await api.artifact(latest.id);
        const feedback = [full.resolution?.comment, ...full.reviews.filter((r) => r.verdict === "reject").map((r) => r.comment)].filter((c): c is string => !!c?.trim());
        log(worker.id, `revising ${latest.id} (revision ${latest.revision}) on ${p.id}`);
        try {
          const input = await worker.revise(p, latest, [...new Set(feedback)], (m) => tell(p, m));
          await api.submit(p.id, { ...input, supersedes: latest.id });
        } catch (e) {
          await fail(p, "revise its work", e);
          if (e instanceof Waiting) continue;
        }
        return;
      }
      if (latest.status === "approved") {
        try {
          const reason = worker.finish ? await worker.finish(p, latest) : undefined;
          await api.complete(p.id, reason ?? `${latest.title} was approved.`);
          log(worker.id, `completed ${p.id}`);
        } catch (e) {
          await fail(p, "finish after approval", e);
          if (e instanceof Waiting) continue;
        }
        return;
      }
    }

    // 2. New work: the oldest open proposal it handles.
    const open = (await api.proposals({ status: "open" })).filter((p) => worker.handles.includes(p.kind)).reverse();
    const next = open[0];
    if (!next) return;
    await api.claim(next.id);
    log(worker.id, `claimed ${next.id}: ${next.title}`);
    await submitWork(next);
  };

  /** False if it has to wait. */
  const submitWork = async (p: Proposal): Promise<boolean> => {
    try {
      const input = await worker.work(p, (m) => tell(p, m));
      const art = await api.submit(p.id, input);
      log(worker.id, `submitted ${art.id} for ${p.id} (${art.status})`);
    } catch (e) {
      await fail(p, "do the work", e);
      if (e instanceof Waiting) return false;
    }
    return true;
  };

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await step();
    } catch (e) {
      log(worker.id, `poll failed: ${e instanceof Error ? e.message : e}`);
    } finally {
      busy = false;
    }
  };

  tick();
  return setInterval(tick, pollMs);
}

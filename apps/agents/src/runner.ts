/**
 * The loop every agent here runs. It only reads and writes Arsenale records, so state survives
 * restarts: the workspace, not the agent, knows what is open, rejected or approved.
 *
 *   open proposal it handles      → claim it, do the work, submit an artifact
 *   its artifact was rejected     → revise with the reviewers' comments, submit a new revision
 *   its artifact was approved     → finish (e.g. merge), complete the proposal
 *   claimed but nothing submitted → (after a crash) do the work again
 */
import type { Artifact, Proposal } from "@arsenale/spec";
import type { AgentApi, ArtifactInput } from "./arsenale";

export interface Worker {
  id: string;
  name: string;
  description: string;
  handles: string[];
  /** Do the work for a proposal. */
  work(p: Proposal): Promise<ArtifactInput>;
  /** Revise a rejected artifact, given what reviewers asked for. */
  revise(p: Proposal, rejected: Artifact, feedback: string[]): Promise<ArtifactInput>;
  /** Finish after approval. Returns the reason recorded when the proposal is completed. */
  finish?(p: Proposal, approved: Artifact): Promise<string | undefined>;
}

const log = (who: string, msg: string) => console.error(`[${who}] ${msg}`);

export function startWorker(worker: Worker, api: AgentApi, pollMs: number) {
  let busy = false;
  // Proposals this process gave up on, so one failure doesn't loop.
  const failed = new Set<string>();

  const fail = async (p: Proposal, step: string, e: unknown) => {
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
      if (!artifacts.length) {
        log(worker.id, `resuming ${p.id}: ${p.title}`);
        await submitWork(p);
        return;
      }
      const latest = work.sort((a, b) => b.revision - a.revision || b.createdAt.localeCompare(a.createdAt))[0];
      if (!latest) continue;
      if (latest.status === "rejected") {
        const full = await api.artifact(latest.id);
        const feedback = [full.resolution?.comment, ...full.reviews.filter((r) => r.verdict === "reject").map((r) => r.comment)].filter((c): c is string => !!c?.trim());
        log(worker.id, `revising ${latest.id} (revision ${latest.revision}) on ${p.id}`);
        try {
          const input = await worker.revise(p, latest, [...new Set(feedback)]);
          await api.submit(p.id, { ...input, supersedes: latest.id });
        } catch (e) {
          await fail(p, "revise its work", e);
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

  const submitWork = async (p: Proposal) => {
    try {
      const input = await worker.work(p);
      const art = await api.submit(p.id, input);
      log(worker.id, `submitted ${art.id} for ${p.id} (${art.status})`);
    } catch (e) {
      await fail(p, "do the work", e);
    }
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

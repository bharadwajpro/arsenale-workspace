/**
 * The HTTP API the web UI uses. It is a thin layer over the Arsenale engine: every rule (who may
 * propose, review or withdraw, how reviews combine) lives in the engine, not here.
 *
 * There is no login yet. The UI says who it acts as with the `X-Arsenale-As: person:<id>` header,
 * and the engine checks that the person exists and is active.
 */
import { EngineError, type Engine } from "@arsenale/server";
import type { Actor, Artifact, Event, Proposal } from "@arsenale/spec";

const STATUS: Record<EngineError["code"], number> = { invalid: 400, forbidden: 403, not_found: 404, conflict: 409 };

const json = (body: unknown, status = 200) => Response.json(body, { status });

async function body<T = Record<string, unknown>>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new EngineError("invalid", "request body must be JSON");
  }
}

export function createApi(engine: Engine) {
  const actorOf = async (req: Request): Promise<Actor> => {
    const as = req.headers.get("x-arsenale-as");
    const m = as ? /^person:(.+)$/.exec(as) : null;
    if (!m) throw new EngineError("invalid", "say who you are acting as (X-Arsenale-As: person:<id>)");
    return engine.resolveActor({ type: "person", id: m[1]! });
  };

  /** Proposals with how many of their artifacts are in review, approved or rejected. */
  const withCounts = async (proposals: Proposal[]) => {
    const all = await engine.listArtifacts({}, { limit: 5000 });
    const by = new Map<string, Artifact[]>();
    for (const a of all) by.set(a.proposalId, [...(by.get(a.proposalId) ?? []), a]);
    return proposals.map((p) => {
      const arts = (by.get(p.id) ?? []).filter((a) => a.status !== "superseded" && a.status !== "withdrawn");
      return { ...p, artifactCounts: { total: arts.length, inReview: arts.filter((a) => a.status === "in_review").length } };
    });
  };

  /** Events about a set of records, oldest first. */
  const activity = async (ids: string[]) => {
    const lists = await Promise.all(ids.map((subjectId) => engine.events({ subjectId, limit: 200 })));
    return lists.flat().sort((a, b) => a.seq - b.seq);
  };

  type Handler = (req: Request, params: string[]) => Promise<unknown>;
  const routes: [method: string, pattern: RegExp, handler: Handler][] = [
    [
      "GET",
      /^\/api\/workspace$/,
      async () => ({
        people: await engine.listPeople(),
        personas: await engine.listPersonas(),
        agents: await engine.listAgents(),
        models: engine.providers?.list() ?? [],
      }),
    ],
    [
      "POST",
      /^\/api\/people$/,
      async (req) => {
        const b = await body<{ name?: string; email?: string; personaIds?: string[] }>(req);
        const roles = (b.personaIds ?? []).map((personaId) => ({ personaId }));
        // No login yet: adding a person is workspace setup, done as the system.
        return engine.createPerson({ type: "system" }, { name: b.name ?? "", email: b.email || undefined, roles });
      },
    ],
    [
      "GET",
      /^\/api\/proposals$/,
      async (req) => {
        const q = new URL(req.url).searchParams;
        return withCounts(await engine.listProposals({ status: q.get("status") ?? undefined, proposedBy: q.get("proposedBy") ?? undefined }, { limit: 500 }));
      },
    ],
    ["POST", /^\/api\/proposals$/, async (req) => engine.createProposal(await actorOf(req), await body(req))],
    [
      "GET",
      /^\/api\/proposals\/([^/]+)$/,
      async (_req, [id]) => {
        const proposal = await engine.getProposal(id!);
        const artifacts = await engine.listArtifacts({ proposalId: id }, { limit: 500 });
        return { proposal, artifacts, activity: await activity([id!, ...artifacts.map((a) => a.id)]) };
      },
    ],
    [
      "POST",
      /^\/api\/proposals\/([^/]+)\/(withdraw|complete|submit)$/,
      async (req, [id, action]) => {
        const { reason } = await body<{ reason?: string }>(req).catch(() => ({ reason: undefined }));
        const actor = await actorOf(req);
        if (action === "submit") return engine.submitProposal(actor, id!);
        return action === "withdraw" ? engine.withdrawProposal(actor, id!, reason) : engine.completeProposal(actor, id!, reason);
      },
    ],
    [
      "GET",
      /^\/api\/artifacts$/,
      async (req) => {
        const q = new URL(req.url).searchParams;
        const artifacts = await engine.listArtifacts({ status: q.get("status") ?? undefined }, { limit: 500 });
        const titles = new Map((await engine.listProposals({}, { limit: 5000 })).map((p) => [p.id, p.title]));
        return artifacts.map((a) => ({ ...a, proposalTitle: titles.get(a.proposalId) ?? "" }));
      },
    ],
    [
      "GET",
      /^\/api\/artifacts\/([^/]+)$/,
      async (_req, [id]) => {
        const artifact = await engine.getArtifact(id!);
        const [proposal, reviews, siblings] = await Promise.all([
          engine.getProposal(artifact.proposalId),
          engine.listReviews(id!),
          engine.listArtifacts({ proposalId: artifact.proposalId }, { limit: 500 }),
        ]);
        // The chain of revisions this artifact belongs to, oldest first.
        const revisions = siblings.filter((a) => a.kind === artifact.kind).sort((a, b) => a.revision - b.revision);
        return { artifact, proposal, reviews, revisions, activity: await activity([id!]) };
      },
    ],
    [
      "POST",
      /^\/api\/artifacts\/([^/]+)\/review$/,
      async (req, [id]) => engine.reviewArtifact(await actorOf(req), id!, await body(req)),
    ],
    [
      "GET",
      /^\/api\/queue$/,
      async (req) => {
        const actor = await actorOf(req);
        const q = new URL(req.url).searchParams;
        return engine.queue(actor.type === "person" ? actor.id : "", { include: q.get("include") === "all" ? "all" : "open" });
      },
    ],
  ];

  /** Server-sent events: one `change` message per engine event, so the UI can refresh. */
  const stream = (req: Request) => {
    let unsubscribe = () => {};
    const enc = new TextEncoder();
    const body = new ReadableStream({
      start(ctrl) {
        const send = (e: Event) => ctrl.enqueue(enc.encode(`event: change\ndata: ${JSON.stringify({ seq: e.seq, type: e.type, subject: e.subject })}\n\n`));
        unsubscribe = engine.subscribe(send);
        ctrl.enqueue(enc.encode(": connected\n\n"));
        const ping = setInterval(() => ctrl.enqueue(enc.encode(": ping\n\n")), 25_000);
        req.signal.addEventListener("abort", () => {
          clearInterval(ping);
          unsubscribe();
          try {
            ctrl.close();
          } catch {}
        });
      },
      cancel: () => unsubscribe(),
    });
    return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } });
  };

  return async function handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (path === "/api/events" && req.method === "GET") return stream(req);
    for (const [method, pattern, handler] of routes) {
      const m = pattern.exec(path);
      if (!m || method !== req.method) continue;
      try {
        return json(await handler(req, m.slice(1)), method === "POST" ? 201 : 200);
      } catch (e) {
        if (e instanceof EngineError) return json({ error: e.code, message: e.message, details: e.details }, STATUS[e.code]);
        console.error("[workspace]", e);
        return json({ error: "internal", message: "something went wrong" }, 500);
      }
    }
    return json({ error: "not_found", message: `no route ${req.method} ${path}` }, 404);
  };
}

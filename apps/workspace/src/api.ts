/**
 * The HTTP API the web UI uses. It is a thin layer over the Arsenale engine: every rule (who may
 * propose, review or withdraw, how reviews combine) lives in the engine, not here.
 *
 * Everything acts as the signed-in person, taken from the session cookie. Only the routes in
 * `open` work without one: auth status, setup, sign-in and joining by link.
 */
import { EngineError, type Engine } from "@arsenale/server";
import { BUILTIN_ARTIFACT_KINDS, DelegateUpdate, type Artifact, type DelegateKind, type Event, type Person, type Proposal } from "@arsenale/spec";
import { activePerson, hashPassword, SESSION_DAYS, type Auth } from "./auth";
import { clientAddress, HttpError, isHttps, readText, sameOrigin } from "./http";
import { listDirectories, type Projects } from "./projects";

const STATUS: Record<EngineError["code"], number> = { invalid: 400, forbidden: 403, not_found: 404, conflict: 409 };

const COOKIE = "arsenale_session";
/** Room for the longest markdown the standard allows, even when every character is escaped. */
const MAX_BODY = 2 * 1024 * 1024;
const MAX_OPEN_BODY = 16 * 1024;

const json = (body: unknown, status = 200, headers?: Record<string, string>) => Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

async function body<T = Record<string, unknown>>(req: Request, max = MAX_BODY): Promise<T> {
  const text = await readText(req, max);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text || "{}");
  } catch {}
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new EngineError("invalid", "request body must be a JSON object");
  return parsed as T;
}

/** A required text field. */
function text(v: unknown, what: string): string {
  if (typeof v !== "string" || !v.trim()) throw new EngineError("invalid", `${what} is missing`);
  return v;
}

const sessionId = (req: Request) =>
  req.headers
    .get("cookie")
    ?.split(/; */)
    .find((c) => c.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);

const cookie = (req: Request, value: string, maxAge: number) => ({
  "set-cookie": `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(req) ? "; Secure" : ""}`,
});

type PersonInput = { name?: unknown; email?: unknown; personaIds?: unknown };

export function createApi(engine: Engine, auth: Auth, projects: Projects) {
  /** The signed-in person, or undefined. Being deactivated ends a person's sessions. */
  const signedIn = async (req: Request): Promise<{ me: Person; session: string } | undefined> => {
    const session = sessionId(req);
    const personId = session && auth.sessionPerson(session);
    if (!personId) return undefined;
    const me = await activePerson(engine, personId);
    if (me) return { me, session };
    await auth.endSession(session);
    return undefined;
  };

  /** What the forms for a person send. The engine validates the rest. */
  const personFields = (b: PersonInput) => ({
    name: text(b.name, "the name").trim(),
    email: typeof b.email === "string" && b.email.trim() ? b.email.trim() : undefined,
    personaIds: Array.isArray(b.personaIds) ? b.personaIds.map(String) : [],
  });
  const newPerson = (b: PersonInput) => {
    const { name, email, personaIds } = personFields(b);
    return { name, email, roles: personaIds.map((personaId) => ({ personaId })) };
  };

  const signIn = async (req: Request, person: Person) => json({ person }, 201, cookie(req, await auth.createSession(person.id), SESSION_DAYS * 86_400));

  const linkGone = () => new HttpError(410, "link_expired", "this link has expired or was already used; ask for a new one");
  /** The person a one-time link is for. */
  const invited = async (code: unknown) => {
    const id = typeof code === "string" ? auth.invitedPerson(code) : undefined;
    const person = id && (await activePerson(engine, id));
    if (!person) throw linkGone();
    return person;
  };

  let settingUp = false;
  const setupClosed = () => new HttpError(409, "conflict", "this workspace is already set up; sign in instead");

  // ── Routes that work without a session ──
  const open: Record<string, (req: Request, address: string) => Promise<Response>> = {
    "GET /api/auth": async (req) => {
      const session = await signedIn(req);
      if (session) return json({ state: "signed_in", person: session.me });
      if (!auth.setupOpen()) return json({ state: "signed_out" });
      return json({
        state: "setup",
        people: (await engine.listPeople()).filter((p) => p.active).map(({ id, name }) => ({ id, name })),
        personas: await engine.listPersonas(),
      });
    },
    "POST /api/auth/setup": async (req) => {
      const b = await body<PersonInput & { personId?: string; password?: unknown }>(req, MAX_OPEN_BODY);
      if (!auth.setupOpen()) throw setupClosed();
      const hash = await hashPassword(b.password);
      // One at a time, so the request that loses doesn't leave a person behind.
      if (settingUp || !auth.setupOpen()) throw setupClosed();
      settingUp = true;
      try {
        const person = b.personId ? await engine.getPerson(String(b.personId)) : await engine.createPerson({ type: "system" }, newPerson(b));
        if (!person.active) throw new EngineError("invalid", "that person is not active");
        if (!(await auth.setFirstPassword(person.id, hash))) throw setupClosed();
        return await signIn(req, person);
      } finally {
        settingUp = false;
      }
    },
    "POST /api/auth/sign-in": async (req, address) => {
      const b = await body<{ login?: unknown; password?: unknown }>(req, MAX_OPEN_BODY);
      const person = await auth.signIn(await engine.listPeople(), text(b.login, "the name or email"), text(b.password, "the password"), address);
      if (!person) throw new HttpError(401, "sign_in_failed", "that name or email and password don't match");
      return signIn(req, person);
    },
    "POST /api/auth/join/check": async (req) => {
      const person = await invited((await body<{ code?: unknown }>(req, MAX_OPEN_BODY)).code);
      return json({ name: person.name });
    },
    "POST /api/auth/join": async (req) => {
      const b = await body<{ code?: unknown; password?: unknown }>(req, MAX_OPEN_BODY);
      const person = await invited(b.code);
      const hash = await hashPassword(b.password);
      if (!(await auth.join(String(b.code), hash))) throw linkGone();
      return signIn(req, person);
    },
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
    return lists.flat().sort((a, b) => a.seq - b.seq).map(withoutDelegateNotes);
  };

  type Ctx = { req: Request; me: Person; actor: { type: "person"; id: string }; session: string };
  type Handler = (ctx: Ctx, params: string[]) => Promise<unknown>;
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

    // ── Your account ──
    [
      "POST",
      /^\/api\/auth\/sign-out$/,
      async ({ req, session }) => {
        await auth.endSession(session);
        return json({}, 200, cookie(req, "", 0));
      },
    ],
    [
      "POST",
      /^\/api\/auth\/password$/,
      async ({ req, me, session }) => {
        const b = await body<{ current?: unknown; next?: unknown }>(req);
        await auth.changePassword(me.id, session, text(b.current, "the current password"), b.next);
        return {};
      },
    ],
    ["GET", /^\/api\/tokens$/, async ({ me }) => auth.listTokens(me.id)],
    [
      "POST",
      /^\/api\/tokens$/,
      async ({ req, me }) => {
        const b = await body<{ name?: unknown; kind?: unknown }>(req);
        if (b.kind !== "agent" && b.kind !== "personal") throw new EngineError("invalid", "kind must be agent or personal");
        return auth.createToken(b.kind, text(b.name, "the name").trim().slice(0, 200), me.id);
      },
    ],
    [
      "DELETE",
      /^\/api\/tokens\/([^/]+)$/,
      async ({ me }, [id]) => {
        await auth.revokeToken(id!, me.id);
        return {};
      },
    ],

    // ── Your delegates. Always the signed-in person's own: no route takes a person id. ──
    [
      "GET",
      /^\/api\/delegates$/,
      async ({ me }) => {
        const one = async (kind: DelegateKind) => ({
          delegate: await engine.getDelegate(me.id, kind),
          templates: await engine.listTemplates(kind),
          runs: await Promise.all(
            (await engine.delegateRuns(me.id, kind, 20)).map(async (r) => ({
              ...r,
              title: r.subject.type === "artifact" ? (await engine.getArtifact(r.subject.id)).title : undefined,
            })),
          ),
        });
        return { decision: await one("decision"), prioritization: await one("prioritization"), artifactKinds: BUILTIN_ARTIFACT_KINDS };
      },
    ],
    [
      "PATCH",
      /^\/api\/delegates\/(decision|prioritization)$/,
      async ({ req, me, actor }, [kind]) => {
        const input = DelegateUpdate.safeParse(await body(req));
        if (!input.success) throw new EngineError("invalid", "those delegate settings aren't valid", input.error.issues);
        return engine.updateDelegate(actor, me.id, kind as DelegateKind, input.data);
      },
    ],

    // ── People ──
    [
      "GET",
      /^\/api\/people$/,
      async () => {
        const joined = auth.joined();
        return (await engine.listPeople()).map((p) => ({ ...p, joined: joined.has(p.id) }));
      },
    ],
    [
      "POST",
      /^\/api\/people$/,
      async ({ req, actor }) => {
        const person = await engine.createPerson(actor, newPerson(await body(req)));
        return { person, code: await auth.createInvite(person.id) };
      },
    ],
    [
      "PATCH",
      /^\/api\/people\/([^/]+)$/,
      async ({ req, actor }, [id]) => {
        const b = await body<PersonInput & { rev?: unknown }>(req);
        if (!Number.isInteger(b.rev)) throw new EngineError("invalid", "rev is missing");
        const { name, email, personaIds } = personFields(b);
        const cur = await engine.getPerson(id!);
        // Roles they keep also keep their extra responsibilities and systems.
        const roles = personaIds.map((personaId) => cur.roles.find((r) => r.personaId === personaId) ?? { personaId });
        return engine.updatePerson(actor, id!, { name, email, roles, rev: b.rev as number });
      },
    ],
    [
      "POST",
      /^\/api\/people\/([^/]+)\/invite$/,
      async (_ctx, [id]) => {
        const person = await engine.getPerson(id!);
        if (!person.active) throw new EngineError("invalid", "that person is not active");
        return { code: await auth.createInvite(person.id) };
      },
    ],

    // ── Projects ──
    ["GET", /^\/api\/projects$/, async () => projects.list()],
    ["POST", /^\/api\/projects$/, async ({ req }) => projects.add(await body(req))],
    ["GET", /^\/api\/directories$/, async ({ req }) => listDirectories(new URL(req.url).searchParams.get("path") ?? "~")],
    [
      "DELETE",
      /^\/api\/projects\/([^/]+)$/,
      async (_ctx, [name]) => {
        let decoded = name!;
        try {
          decoded = decodeURIComponent(decoded);
        } catch {} // not encoded properly: no project has that name
        projects.remove(decoded);
        return {};
      },
    ],

    // ── Work ──
    [
      "GET",
      /^\/api\/proposals$/,
      async ({ req }) => {
        const q = new URL(req.url).searchParams;
        return withCounts(await engine.listProposals({ status: q.get("status") ?? undefined, proposedBy: q.get("proposedBy") ?? undefined }, { limit: 500 }));
      },
    ],
    ["POST", /^\/api\/proposals$/, async ({ req, actor }) => engine.createProposal(actor, await body(req))],
    [
      "GET",
      /^\/api\/proposals\/([^/]+)$/,
      async (_ctx, [id]) => {
        const proposal = await engine.getProposal(id!);
        const artifacts = await engine.listArtifacts({ proposalId: id }, { limit: 500 });
        return { proposal, artifacts, activity: await activity([id!, ...artifacts.map((a) => a.id)]) };
      },
    ],
    [
      "POST",
      /^\/api\/proposals\/([^/]+)\/(withdraw|complete|submit)$/,
      async ({ req, actor }, [id, action]) => {
        const { reason } = await body<{ reason?: string }>(req);
        if (action === "submit") return engine.submitProposal(actor, id!);
        return action === "withdraw" ? engine.withdrawProposal(actor, id!, reason) : engine.completeProposal(actor, id!, reason);
      },
    ],
    [
      "GET",
      /^\/api\/artifacts$/,
      async ({ req }) => {
        const q = new URL(req.url).searchParams;
        const artifacts = await engine.listArtifacts({ status: q.get("status") ?? undefined }, { limit: 500 });
        const titles = new Map((await engine.listProposals({}, { limit: 5000 })).map((p) => [p.id, p.title]));
        return artifacts.map((a) => ({ ...a, proposalTitle: titles.get(a.proposalId) ?? "" }));
      },
    ],
    [
      "GET",
      /^\/api\/artifacts\/([^/]+)$/,
      async (_ctx, [id]) => {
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
      async ({ req, actor }, [id]) => engine.reviewArtifact(actor, id!, await body(req)),
    ],
    [
      "GET",
      /^\/api\/queue$/,
      async ({ req, me }) => {
        const q = new URL(req.url).searchParams;
        return engine.queue(me.id, { include: q.get("include") === "all" ? "all" : "open" });
      },
    ],
  ];

  /** Server-sent events: one `change` message per engine event, so the UI can refresh. Ends when the session does. */
  const stream = (req: Request) => {
    const enc = new TextEncoder();
    let stop = () => {};
    const body = new ReadableStream({
      start(ctrl) {
        const send = async (message: string) => {
          const ok = await signedIn(req).catch(() => undefined);
          try {
            if (ok) return ctrl.enqueue(enc.encode(message));
            stop();
            ctrl.close();
          } catch {} // already closed
        };
        const unsubscribe = engine.subscribe((e: Event) => send(`event: change\ndata: ${JSON.stringify({ seq: e.seq, type: e.type, subject: e.subject })}\n\n`));
        const ping = setInterval(() => send(": ping\n\n"), 25_000);
        stop = () => {
          clearInterval(ping);
          unsubscribe();
        };
        ctrl.enqueue(enc.encode(": connected\n\n"));
        req.signal.addEventListener("abort", () => {
          stop();
          try {
            ctrl.close();
          } catch {}
        });
      },
      cancel: () => stop(),
    });
    return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } });
  };

  const route = async (req: Request, peer: string): Promise<Response> => {
    if (!sameOrigin(req)) throw new HttpError(403, "forbidden", "requests from other sites are refused");
    const path = new URL(req.url).pathname;
    const key = `${req.method} ${path}`;
    if (Object.hasOwn(open, key)) return open[key]!(req, clientAddress(req, peer));
    const session = await signedIn(req);
    if (!session) throw new HttpError(401, "signed_out", "sign in first");
    if (key === "GET /api/events") return stream(req);
    for (const [method, pattern, handler] of routes) {
      const m = pattern.exec(path);
      if (!m || method !== req.method) continue;
      const out = await handler({ req, ...session, actor: { type: "person", id: session.me.id } }, m.slice(1));
      return out instanceof Response ? out : json(out, method === "POST" ? 201 : 200);
    }
    throw new HttpError(404, "not_found", `no route ${key}`);
  };

  /** `peer` is the address of the connection, for the limit on failed sign-ins. */
  return async function handle(req: Request, peer = ""): Promise<Response> {
    try {
      return await route(req, peer);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.code, message: e.message }, e.status);
      if (e instanceof EngineError) return json({ error: e.code, message: e.message, details: e.details }, STATUS[e.code]);
      console.error("[workspace]", e);
      return json({ error: "internal", message: "something went wrong" }, 500);
    }
  };
}

/** Why a delegate left something to its person is between the two of them. */
function withoutDelegateNotes(e: Event): Event {
  if (e.actor.type !== "delegate" || !e.type.startsWith("delegate.")) return e;
  const { rationale: _r, confidence: _c, ...data } = e.data;
  return { ...e, data };
}

import { beforeEach, describe, expect, test } from "bun:test";
import { DEFAULTS_DIR, Engine, seedDefaults, SqliteStorage } from "@arsenale/server";
import type { Artifact, Person, Proposal } from "@arsenale/spec";
import { createApi } from "../src/api";

let engine: Engine;
let handle: (req: Request) => Promise<Response>;

const call = async <T = any>(method: string, path: string, opts: { as?: string; body?: unknown } = {}) => {
  const res = await handle(
    new Request(`http://test${path}`, {
      method,
      headers: { "content-type": "application/json", ...(opts.as ? { "x-arsenale-as": `person:${opts.as}` } : {}) },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
  );
  return { status: res.status, data: (await res.json()) as T };
};

beforeEach(async () => {
  engine = new Engine({ storage: new SqliteStorage(":memory:") });
  await seedDefaults(engine, DEFAULTS_DIR);
  handle = createApi(engine);
});

describe("workspace API", () => {
  test("first run: no people, then add one", async () => {
    const ws = await call("GET", "/api/workspace");
    expect(ws.data.people).toEqual([]);
    expect(ws.data.personas.map((p: { id: string }) => p.id)).toContain("software-engineer");

    const added = await call<Person>("POST", "/api/people", { body: { name: "Ada", personaIds: ["software-engineer"] } });
    expect(added.status).toBe(201);
    expect(added.data.roles).toEqual([{ personaId: "software-engineer", responsibilities: [] }]);
  });

  test("a person without roles is refused", async () => {
    const res = await call("POST", "/api/people", { body: { name: "Nobody", personaIds: [] } });
    expect(res.status).toBe(400);
  });

  test("writes need to say who they act as", async () => {
    const res = await call("POST", "/api/proposals", { body: { kind: "research", title: "x" } });
    expect(res.status).toBe(400);
    expect(res.data.message).toContain("acting as");
    const unknown = await call("POST", "/api/proposals", { as: "per_nope", body: { kind: "research", title: "x" } });
    expect(unknown.status).toBe(400);
  });

  test("propose, an agent answers, the proposer approves", async () => {
    const ada = (await call<Person>("POST", "/api/people", { body: { name: "Ada", personaIds: ["product-manager"] } })).data;
    const p = (await call<Proposal>("POST", "/api/proposals", { as: ada.id, body: { kind: "research", title: "What is MCP?", body: "Short answer please." } })).data;
    expect(p.status).toBe("open");

    // The agent side works through the engine (in production, through /mcp).
    const agent = await engine.registerAgent({ type: "system" }, { name: "Researcher", handles: ["research"] });
    const art = await engine.submitArtifact({ type: "agent", id: agent.id }, p.id, {
      kind: "report",
      title: "MCP in one page",
      content: { format: "markdown", body: "# MCP\nA protocol." },
    });
    await engine.idle();

    const queue = await call("GET", "/api/queue", { as: ada.id });
    expect(queue.data.items.map((i: { artifactId: string }) => i.artifactId)).toEqual([art.id]);

    const list = await call("GET", "/api/proposals", {});
    expect(list.data[0].artifactCounts).toEqual({ total: 1, inReview: 1 });

    const rejectWithoutComment = await call("POST", `/api/artifacts/${art.id}/review`, { as: ada.id, body: { verdict: "reject" } });
    expect(rejectWithoutComment.status).toBe(400);

    const approved = await call<{ artifact: Artifact }>("POST", `/api/artifacts/${art.id}/review`, { as: ada.id, body: { verdict: "approve", comment: "Thanks" } });
    expect(approved.status).toBe(201);
    expect(approved.data.artifact.status).toBe("approved");
    expect(approved.data.artifact.resolution?.via).toBe("human");

    const detail = await call("GET", `/api/artifacts/${art.id}`);
    expect(detail.data.reviews).toHaveLength(1);
    expect(detail.data.proposal.id).toBe(p.id);
    expect(detail.data.activity.map((e: { type: string }) => e.type)).toContain("artifact.approved");

    const prop = await call("GET", `/api/proposals/${p.id}`);
    expect(prop.data.activity.map((e: { type: string }) => e.type)).toEqual(expect.arrayContaining(["proposal.created", "artifact.submitted"]));

    expect((await call("GET", "/api/queue", { as: ada.id })).data.items).toEqual([]);
  });

  test("someone who isn't a reviewer can't decide", async () => {
    const ada = (await call<Person>("POST", "/api/people", { body: { name: "Ada", personaIds: ["product-manager"] } })).data;
    const bob = (await call<Person>("POST", "/api/people", { body: { name: "Bob", personaIds: ["people-manager"] } })).data;
    const p = (await call<Proposal>("POST", "/api/proposals", { as: ada.id, body: { kind: "research", title: "Q" } })).data;
    const agent = await engine.registerAgent({ type: "system" }, { name: "R" });
    const art = await engine.submitArtifact({ type: "agent", id: agent.id }, p.id, { kind: "report", title: "A", content: { format: "text", body: "a" } });
    const res = await call("POST", `/api/artifacts/${art.id}/review`, { as: bob.id, body: { verdict: "approve" } });
    expect(res.status).toBe(403);
  });

  test("drafts open on submit, and only the proposer can withdraw", async () => {
    const ada = (await call<Person>("POST", "/api/people", { body: { name: "Ada", personaIds: ["product-manager"] } })).data;
    const bob = (await call<Person>("POST", "/api/people", { body: { name: "Bob", personaIds: ["software-engineer"] } })).data;
    const p = (await call<Proposal>("POST", "/api/proposals", { as: ada.id, body: { kind: "improvement", title: "Faster", systems: ["acme/api"], submit: false } })).data;
    expect(p.status).toBe("draft");
    expect((await call<Proposal>("POST", `/api/proposals/${p.id}/submit`, { as: ada.id })).data.status).toBe("open");
    expect((await call("POST", `/api/proposals/${p.id}/withdraw`, { as: bob.id, body: {} })).status).toBe(403);
    expect((await call<Proposal>("POST", `/api/proposals/${p.id}/withdraw`, { as: ada.id, body: {} })).data.status).toBe("withdrawn");
  });

  test("unknown routes and records are 404s", async () => {
    expect((await call("GET", "/api/nope")).status).toBe(404);
    expect((await call("GET", "/api/proposals/prp_missing")).status).toBe(404);
  });
});

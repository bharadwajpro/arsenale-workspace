import { beforeEach, describe, expect, test } from "bun:test";
import type { Artifact, Person, Proposal } from "@arsenale/spec";
import { workspace, type TestWorkspace } from "./helpers";

let w: TestWorkspace;
let engine: TestWorkspace["engine"];
let call: TestWorkspace["call"];

beforeEach(async () => {
  w = await workspace();
  ({ engine, call } = w);
});

describe("workspace API", () => {
  test("first run: no people, then set yourself up", async () => {
    const first = await call("GET", "/api/auth");
    expect(first.data).toMatchObject({ state: "setup", people: [] });
    expect(first.data.personas.map((p: { id: string }) => p.id)).toContain("software-engineer");

    const ada = await w.setup("Ada", ["software-engineer"]);
    expect(ada.roles).toEqual([{ personaId: "software-engineer", responsibilities: [] }]);
    const ws = await call("GET", "/api/workspace", { as: ada.as });
    expect(ws.data.people.map((p: Person) => p.name)).toEqual(["Ada"]);
    expect(ws.data.personas.map((p: { id: string }) => p.id)).toContain("software-engineer");
  });

  test("adding a person", async () => {
    const ada = await w.setup();
    const added = await call<{ person: Person }>("POST", "/api/people", { as: ada.as, body: { name: "Bob", personaIds: ["software-engineer"] } });
    expect(added.status).toBe(201);
    expect(added.data.person.roles).toEqual([{ personaId: "software-engineer", responsibilities: [] }]);
    expect((await engine.events({ type: "person.created" })).at(-1)!.actor).toEqual({ type: "person", id: ada.id });
  });

  test("a person without roles is refused", async () => {
    const ada = await w.setup();
    const res = await call("POST", "/api/people", { as: ada.as, body: { name: "Nobody", personaIds: [] } });
    expect(res.status).toBe(400);
  });

  test("the acting person comes from the session, whatever the request claims", async () => {
    const claim = { headers: { "x-arsenale-as": "person:per_someone" }, body: { kind: "research", title: "x", proposedBy: { type: "person", id: "per_someone" } } };
    expect((await call("POST", "/api/proposals", claim)).status).toBe(401);
    const ada = await w.setup();
    const p = await call<Proposal>("POST", "/api/proposals", { ...claim, as: ada.as });
    expect(p.data.proposedBy).toEqual({ type: "person", id: ada.id });
  });

  test("propose, an agent answers, the proposer approves", async () => {
    const ada = await w.setup("Ada", ["product-manager"]);
    const p = (await call<Proposal>("POST", "/api/proposals", { as: ada.as, body: { kind: "research", title: "What is MCP?", body: "Short answer please." } })).data;
    expect(p.status).toBe("open");

    // The agent side works through the engine (in production, through /mcp).
    const agent = await engine.registerAgent({ type: "system" }, { name: "Researcher", handles: ["research"] });
    const art = await engine.submitArtifact({ type: "agent", id: agent.id }, p.id, {
      kind: "report",
      title: "MCP in one page",
      content: { format: "markdown", body: "# MCP\nA protocol." },
    });
    await engine.idle();

    const queue = await call("GET", "/api/queue", { as: ada.as });
    expect(queue.data.items.map((i: { artifactId: string }) => i.artifactId)).toEqual([art.id]);

    const list = await call("GET", "/api/proposals", { as: ada.as });
    expect(list.data[0].artifactCounts).toEqual({ total: 1, inReview: 1 });

    const rejectWithoutComment = await call("POST", `/api/artifacts/${art.id}/review`, { as: ada.as, body: { verdict: "reject" } });
    expect(rejectWithoutComment.status).toBe(400);

    const approved = await call<{ artifact: Artifact }>("POST", `/api/artifacts/${art.id}/review`, { as: ada.as, body: { verdict: "approve", comment: "Thanks" } });
    expect(approved.status).toBe(201);
    expect(approved.data.artifact.status).toBe("approved");
    expect(approved.data.artifact.resolution?.via).toBe("human");

    const detail = await call("GET", `/api/artifacts/${art.id}`, { as: ada.as });
    expect(detail.data.reviews).toHaveLength(1);
    expect(detail.data.proposal.id).toBe(p.id);
    expect(detail.data.activity.map((e: { type: string }) => e.type)).toContain("artifact.approved");

    const prop = await call("GET", `/api/proposals/${p.id}`, { as: ada.as });
    expect(prop.data.activity.map((e: { type: string }) => e.type)).toEqual(expect.arrayContaining(["proposal.created", "artifact.submitted"]));

    expect((await call("GET", "/api/queue", { as: ada.as })).data.items).toEqual([]);
  });

  test("someone who isn't a reviewer can't decide", async () => {
    const ada = await w.setup("Ada", ["product-manager"]);
    const bob = await w.join(ada.as, "Bob", ["people-manager"]);
    const p = (await call<Proposal>("POST", "/api/proposals", { as: ada.as, body: { kind: "research", title: "Q" } })).data;
    const agent = await engine.registerAgent({ type: "system" }, { name: "R" });
    const art = await engine.submitArtifact({ type: "agent", id: agent.id }, p.id, { kind: "report", title: "A", content: { format: "text", body: "a" } });
    const res = await call("POST", `/api/artifacts/${art.id}/review`, { as: bob.as, body: { verdict: "approve" } });
    expect(res.status).toBe(403);
  });

  test("drafts open on submit, and only the proposer can withdraw", async () => {
    const ada = await w.setup("Ada", ["product-manager"]);
    const bob = await w.join(ada.as, "Bob", ["software-engineer"]);
    const p = (await call<Proposal>("POST", "/api/proposals", { as: ada.as, body: { kind: "improvement", title: "Faster", systems: ["acme/api"], submit: false } })).data;
    expect(p.status).toBe("draft");
    expect((await call<Proposal>("POST", `/api/proposals/${p.id}/submit`, { as: ada.as })).data.status).toBe("open");
    expect((await call("POST", `/api/proposals/${p.id}/withdraw`, { as: bob.as, body: {} })).status).toBe(403);
    expect((await call<Proposal>("POST", `/api/proposals/${p.id}/withdraw`, { as: ada.as, body: {} })).data.status).toBe("withdrawn");
  });

  test("unknown routes and records are 404s", async () => {
    const ada = await w.setup();
    expect((await call("GET", "/api/nope", { as: ada.as })).status).toBe(404);
    expect((await call("GET", "/api/proposals/prp_missing", { as: ada.as })).status).toBe(404);
  });

  test("editing a person keeps what the form doesn't show, and a stale edit is a conflict", async () => {
    const ada = await w.setup();
    const bob = await engine.createPerson({ type: "system" }, { name: "Bob", email: "bob@example.com", roles: [{ personaId: "software-engineer", responsibilities: ["api"], systems: ["acme/api"] }] });
    const edit = { name: "Bobby", email: "", personaIds: ["software-engineer", "product-manager"], rev: bob.rev };
    const saved = await call<Person>("PATCH", `/api/people/${bob.id}`, { as: ada.as, body: edit });
    expect(saved.status).toBe(200);
    expect(saved.data).toMatchObject({ name: "Bobby", roles: [{ personaId: "software-engineer", responsibilities: ["api"], systems: ["acme/api"] }, { personaId: "product-manager" }] });
    expect(saved.data.email).toBeUndefined();
    expect((await call("PATCH", `/api/people/${bob.id}`, { as: ada.as, body: edit })).status).toBe(409);
  });
});

describe("delegates", () => {
  test("each person sees and changes only their own", async () => {
    const ada = await w.setup();
    const bob = await w.join(ada.as, "Bob", ["software-engineer"]);
    const body = { enabled: true, instructions: "Ada's private rules", limits: { maxRisk: "medium", minConfidence: 0.9 }, expectedVersion: 0 };
    const saved = await call("PATCH", "/api/delegates/decision", { as: ada.as, body });
    expect(saved.status).toBe(200);
    expect(saved.data).toMatchObject({ personId: ada.id, version: 1, limits: { maxRisk: "medium", minConfidence: 0.9, mayReject: false } });

    const mine = await call("GET", "/api/delegates", { as: ada.as });
    expect(mine.data.decision.delegate.instructions).toBe("Ada's private rules");
    const his = await call("GET", "/api/delegates", { as: bob.as });
    expect(his.data.decision.delegate).toMatchObject({ personId: bob.id, enabled: false });
    expect(JSON.stringify(his.data)).not.toContain("private rules");

    // Naming someone else changes nothing: there is no way to say whose delegate it is.
    await call("PATCH", "/api/delegates/decision", { as: bob.as, body: { personId: ada.id, enabled: false } });
    expect((await engine.getDelegate(ada.id, "decision")).enabled).toBe(true);
    expect((await call("GET", `/api/delegates/${ada.id}`, { as: bob.as })).status).toBe(404);
  });

  test("a stale version is a conflict, and bad limits are refused", async () => {
    const ada = await w.setup();
    expect((await call("PATCH", "/api/delegates/decision", { as: ada.as, body: { enabled: true, expectedVersion: 0 } })).status).toBe(200);
    expect((await call("PATCH", "/api/delegates/decision", { as: ada.as, body: { enabled: false, expectedVersion: 0 } })).status).toBe(409);
    expect((await call("PATCH", "/api/delegates/decision", { as: ada.as, body: { limits: { minConfidence: 2 } } })).status).toBe(400);
    expect((await call("PATCH", "/api/delegates/prioritization", { as: ada.as, body: { limits: { maxRisk: "low" } } })).status).toBe(400);
  });

  test("runs link to the artifact, and why it deferred stays private", async () => {
    const ada = await w.setup();
    const bob = await w.join(ada.as, "Bob", ["software-engineer"]);
    await call("PATCH", "/api/delegates/decision", { as: ada.as, body: { enabled: true, instructions: "Be careful", expectedVersion: 0 } });
    const agent = await engine.registerAgent({ type: "system" }, { name: "R" });
    const p = (await call<Proposal>("POST", "/api/proposals", { as: ada.as, body: { kind: "research", title: "Q" } })).data;
    const art = await engine.submitArtifact({ type: "agent", id: agent.id }, p.id, { kind: "report", title: "The answer", risk: "low", content: { format: "text", body: "a" } });
    const item = (await engine.queue(ada.id)).items[0]!;
    await engine.applyDecision(item.id, { verdict: "approve", confidence: 0.3, rationale: "not sure about this one" }, 1);

    const runs = (await call("GET", "/api/delegates", { as: ada.as })).data.decision.runs;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ outcome: "defer", confidence: 0.3, title: "The answer", subject: { type: "artifact", id: art.id } });
    expect(runs[0].rationale).toContain("not sure about this one");

    const seen = await call("GET", `/api/artifacts/${art.id}`, { as: bob.as });
    expect(seen.data.activity.map((e: { type: string }) => e.type)).toContain("delegate.defer");
    expect(JSON.stringify(seen.data)).not.toContain("not sure about this one");
  });
});

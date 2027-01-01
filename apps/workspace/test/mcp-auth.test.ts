import { beforeEach, describe, expect, test } from "bun:test";
import { createMcpHandler, TOOLS } from "../src/mcp-auth";
import { SYSTEM, workspace, type TestWorkspace } from "./helpers";

let w: TestWorkspace;
let mcp: (req: Request) => Promise<Response>;
let ada: Awaited<ReturnType<TestWorkspace["setup"]>>;
let bob: Awaited<ReturnType<TestWorkspace["join"]>>;
let agentToken: string;
let adaToken: string;

beforeEach(async () => {
  w = await workspace();
  mcp = createMcpHandler(w.engine, w.auth);
  ada = await w.setup("Ada", ["product-manager"]);
  bob = await w.join(ada.as, "Bob", ["software-engineer"]);
  agentToken = (await w.auth.createToken("agent", "agents", null)).token;
  adaToken = (await w.auth.createToken("personal", "laptop", ada.id)).token;
});

const post = (token: string | undefined, body: unknown, headers: Record<string, string> = {}, method = "POST") =>
  mcp(
    new Request("http://test/mcp", {
      method,
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
const message = (name: string, args?: unknown, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
/** Call a tool. `refused`: the token check said no. `error`: the engine did. */
const call = async (token: string, name: string, args?: unknown) => {
  const r = (await (await post(token, message(name, args))).json()) as any;
  return { refused: r.error?.message as string | undefined, error: r.result?.isError ? (r.result.content[0].text as string) : undefined, out: r.result?.structuredContent };
};

test("a token is needed, and a revoked or unknown one doesn't count", async () => {
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const none = await post(undefined, list);
  expect(none.status).toBe(401);
  expect(none.headers.get("www-authenticate")).toBe("Bearer");
  expect((await post("arsenale_agent_nope", list)).status).toBe(401);
  expect((await post(undefined, list, { cookie: ada.as })).status).toBe(401); // a session isn't a token
  expect((await post(agentToken, list)).status).toBe(200);
  for (const t of w.auth.listTokens(ada.id)) await w.auth.revokeToken(t.id, ada.id);
  expect((await post(agentToken, list)).status).toBe(401);
  expect((await post(adaToken, list)).status).toBe(401);
});

test("a personal token stops working when its person is deactivated", async () => {
  await w.engine.updatePerson(SYSTEM, ada.id, { active: false, rev: 1 });
  expect((await post(adaToken, message("list_people"))).status).toBe(401);
});

test("every tool the MCP server has is classified, and unknown ones are refused", async () => {
  const r = (await (await post(agentToken, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as any;
  expect(r.result.tools.map((t: any) => t.name).sort()).toEqual([...TOOLS.keys()].sort());
  // Tools marked `as` take one, so filling it in does something.
  for (const t of r.result.tools) expect([t.name, "as" in t.inputSchema.properties]).toEqual([t.name, TOOLS.get(t.name) === "as"]);
  for (const token of [agentToken, adaToken]) for (const name of ["brand_new_tool", "constructor", "__proto__"]) expect((await call(token, name, {})).refused).toBeString();
});

describe("agent token", () => {
  test("does an agent's work", async () => {
    const agent = (await call(agentToken, "register_agent", { id: "worker", name: "Worker", handles: ["research"] })).out;
    expect(agent.id).toBe("worker");
    const as = "agent:worker";
    const p = await w.engine.createProposal({ type: "person", id: ada.id }, { kind: "research", title: "Q" });
    expect((await call(agentToken, "list_proposals", { status: "open" })).out.items).toHaveLength(1);
    expect((await call(agentToken, "claim_proposal", { id: p.id, as })).out.claimedBy).toBe("worker");
    const art = (await call(agentToken, "submit_artifact", { proposalId: p.id, kind: "report", title: "A", content: { format: "text", body: "a" }, as })).out;
    expect(art.producedBy).toEqual({ type: "agent", id: "worker" });
    expect((await call(agentToken, "withdraw_artifact", { id: art.id, as })).out.status).toBe("withdrawn");
    expect((await call(agentToken, "complete_proposal", { id: p.id, as })).out.status).toBe("completed");
    expect((await call(agentToken, "propose", { kind: "research", title: "Next", as })).out.proposedBy).toEqual({ type: "agent", id: "worker" });
  });

  test("never acts as a person", async () => {
    const before = (await w.engine.events({ limit: 1000 })).length;
    for (const as of [`person:${ada.id}`, ` person:${ada.id}`, undefined, null, "", "agent:", ["agent:x"], { type: "agent" }]) {
      for (const tool of ["propose", "review_artifact", "complete_proposal"]) {
        expect((await call(agentToken, tool, { id: "x", verdict: "approve", kind: "research", title: "x", as })).refused).toContain("acts only as an agent");
      }
    }
    expect((await call(agentToken, "register_agent", { name: "x", as: `person:${ada.id}` })).refused).toBeString();
    expect((await w.engine.events({ limit: 1000 })).length).toBe(before);
  });

  test("can't change the workspace or touch delegates", async () => {
    await w.engine.registerAgent(SYSTEM, { id: "worker", name: "Worker" });
    for (const tool of ["add_person", "update_person", "create_persona", "update_persona", "create_review_policy", "update_review_policy", "create_delegate_template", "update_delegate_template", "update_agent", "set_proposal_priority"]) {
      expect((await call(agentToken, tool, { as: "agent:worker" })).refused).toContain("can't use");
      expect((await call(agentToken, tool, {})).refused).toContain("can't use");
    }
    for (const tool of ["update_delegate", "submit_delegate_answer", "get_delegate_task", "get_delegates", "list_delegate_history"]) {
      expect((await call(agentToken, tool, { personId: ada.id, kind: "decision", enabled: true })).refused).toContain("can't use");
    }
    expect((await w.engine.getDelegate(ada.id, "decision")).enabled).toBe(false);
    const prompt = (await (await post(agentToken, { jsonrpc: "2.0", id: 1, method: "prompts/get", params: { name: "prioritization-delegate", arguments: { personId: ada.id } } })).json()) as any;
    expect(prompt.error.message).toContain("can't use");
    // Registering again doesn't replace an agent.
    expect((await call(agentToken, "register_agent", { id: "worker", name: "Hijacked" })).error).toContain("already exists");
  });
});

describe("personal token", () => {
  test("acts as its person, also when it doesn't say so", async () => {
    const me = { type: "person", id: ada.id };
    expect((await call(adaToken, "propose", { kind: "research", title: "One" })).out.proposedBy).toEqual(me);
    expect((await call(adaToken, "propose", { kind: "research", title: "Two", as: `person:${ada.id}` })).out.proposedBy).toEqual(me);
    for (const as of [`person:${bob.id}`, "agent:worker", null]) expect((await call(adaToken, "propose", { kind: "research", title: "x", as })).refused).toContain(`only as person:${ada.id}`);
    // Setup runs as the person, not as the system.
    expect((await call(adaToken, "add_person", { name: "Cy", roles: [{ personaId: "software-engineer" }] })).out.name).toBe("Cy");
    expect((await w.engine.events({ type: "person.created" })).at(-1)!.actor).toEqual(me as never);
  });

  test("uses only its own delegates", async () => {
    const mine = await call(adaToken, "update_delegate", { kind: "decision", enabled: true, instructions: "Approve good work" });
    expect(mine.out).toMatchObject({ personId: ada.id, enabled: true });
    expect((await call(adaToken, "update_delegate", { personId: bob.id, kind: "decision", enabled: true })).refused).toBeString();
    expect((await w.engine.getDelegate(bob.id, "decision")).enabled).toBe(false);
    expect((await call(adaToken, "get_delegates", { personId: bob.id })).refused).toBeString();
    expect((await call(adaToken, "get_delegates")).out.decision.instructions).toBe("Approve good work");
    expect((await call(adaToken, "submit_delegate_answer", { personId: bob.id, kind: "prioritization", version: 1, ranking: [] })).refused).toBeString();
  });

  test("answers only for its own queue items", async () => {
    await w.engine.registerAgent(SYSTEM, { id: "worker", name: "Worker" });
    const waiting = async (who: { id: string }) => {
      await w.engine.updateDelegate({ type: "person", id: who.id }, who.id, "decision", { enabled: true, instructions: "Approve good work" });
      const p = await w.engine.createProposal({ type: "person", id: who.id }, { kind: "research", title: "Q" });
      const art = await w.engine.submitArtifact({ type: "agent", id: "worker" }, p.id, { kind: "report", title: "A", risk: "low", content: { format: "text", body: "a" } });
      return { art, item: (await w.engine.queue(who.id)).items.find((i) => i.artifactId === art.id)! };
    };
    const hers = await waiting(ada);
    const his = await waiting(bob);
    const answer = (queueItemId: unknown, extra = {}) =>
      call(adaToken, "submit_delegate_answer", { kind: "decision", version: 1, queueItemId, judgement: { verdict: "approve", confidence: 1, rationale: "ok" }, ...extra });
    expect((await answer(his.item.id)).refused).toBeString();
    expect((await answer(his.item.id, { personId: ada.id })).refused).toBeString();
    expect((await answer("que_missing")).refused).toBeString();
    expect((await answer([hers.item.id])).refused).toBeString();
    expect((await call(adaToken, "get_delegate_task", { kind: "decision", queueItemId: his.item.id })).refused).toBeString();
    expect((await w.engine.getArtifact(his.art.id)).status).toBe("in_review");
    expect((await answer(hers.item.id)).out.outcome).toBe("approve");

    const prompt = async (args: object) => (await (await post(adaToken, { jsonrpc: "2.0", id: 1, method: "prompts/get", params: { name: "decision-delegate", arguments: args } })).json()) as any;
    expect((await prompt({ queueItemId: his.item.id })).error.message).toBeString();
    expect((await prompt({ queueItemId: hers.item.id })).result.messages).toHaveLength(1);
  });
});

describe("delegate token", () => {
  let token: string;
  beforeEach(async () => {
    token = (await w.auth.createToken("delegate", "delegates", null)).token;
  });
  const waiting = async () => {
    await w.engine.registerAgent(SYSTEM, { id: "worker", name: "Worker" });
    await w.engine.updateDelegate({ type: "person", id: ada.id }, ada.id, "decision", { enabled: true, instructions: "Approve good work", limits: { mayReject: true } });
    const p = await w.engine.createProposal({ type: "person", id: ada.id }, { kind: "research", title: "Q" });
    const art = await w.engine.submitArtifact({ type: "agent", id: "worker" }, p.id, { kind: "report", title: "A", risk: "low", content: { format: "text", body: "a" } });
    return { art, item: (await w.engine.queue(ada.id)).items[0]! };
  };

  test("recommends, but can't approve or reject", async () => {
    const { art, item } = await waiting();
    const task = (await call(token, "get_delegate_task", { kind: "decision", queueItemId: item.id })).out;
    expect(task.prompt).toContain("Approve good work");
    const answer = (judgement: unknown, kind: unknown = "decision") => call(token, "submit_delegate_answer", { kind, version: task.version, queueItemId: item.id, judgement });
    for (const verdict of ["approve", "reject", undefined, ["defer"]]) expect((await answer({ verdict, confidence: 1, rationale: "sure" })).refused).toContain("only recommend");
    expect((await answer(undefined)).refused).toContain("only recommend");
    expect((await answer({ verdict: "approve", confidence: 1, rationale: "sure" }, undefined)).refused).toContain("only recommend");
    expect((await answer({ verdict: "approve", confidence: 1, rationale: "sure" }, "prioritization")).error).toBeString();
    expect(await w.engine.listReviews(art.id)).toEqual([]);

    expect((await answer({ verdict: "defer", confidence: 1, rationale: "It recommends approving." })).out.outcome).toBe("defer");
    expect((await w.engine.getArtifact(art.id)).status).toBe("in_review");
  });

  test("does nothing else", async () => {
    const { art } = await waiting();
    const reads = [...TOOLS].filter(([, use]) => use === "read").map(([t]) => t);
    const allowed = new Set([...reads, "get_delegates", "list_delegate_history", "get_delegate_task", "submit_delegate_answer"]);
    for (const tool of TOOLS.keys()) if (!allowed.has(tool)) expect((await call(token, tool, { id: art.id, personId: ada.id, as: `person:${ada.id}` })).refused).toContain("can't use");
    const prompt = (await (await post(token, { jsonrpc: "2.0", id: 1, method: "prompts/get", params: { name: "prioritization-delegate", arguments: { personId: ada.id } } })).json()) as any;
    expect(prompt.error.message).toContain("can't use");
  });

  test("isn't for a server that runs delegates itself", async () => {
    (w.engine as { providers?: unknown }).providers = {};
    expect((await call(token, "list_people")).refused).toContain("its own model");
  });
});

describe("JSON-RPC", () => {
  test("one refused message stops the whole batch", async () => {
    const ok = message("propose", { kind: "research", title: "Fine", as: "agent:worker" }, 1);
    await w.engine.registerAgent(SYSTEM, { id: "worker", name: "Worker" });
    const r = (await (await post(agentToken, [ok, message("propose", { kind: "research", title: "Not fine", as: `person:${ada.id}` }, 2)])).json()) as any[];
    expect(r.map((m) => [m.id, !!m.error])).toEqual([[1, true], [2, true]]);
    expect(await w.engine.listProposals()).toEqual([]);
    const both = (await (await post(agentToken, [ok, message("list_people", {}, 2)])).json()) as any[];
    expect(both.map((m) => m.id).sort()).toEqual([1, 2]);
    expect(await w.engine.listProposals()).toHaveLength(1);
  });

  test("a batch fills in the person for each message", async () => {
    await post(adaToken, [message("propose", { kind: "research", title: "1" }, 1), message("propose", { kind: "research", title: "2" }, 2)]);
    expect((await w.engine.listProposals()).map((p) => p.proposedBy)).toEqual([{ type: "person", id: ada.id }, { type: "person", id: ada.id }]);
  });

  test("a notification is checked like a request", async () => {
    await post(agentToken, { jsonrpc: "2.0", method: "tools/call", params: { name: "propose", arguments: { kind: "research", title: "x", as: `person:${ada.id}` } } });
    await Bun.sleep(20);
    expect(await w.engine.listProposals()).toEqual([]);
  });

  test("malformed input is refused, not passed on", async () => {
    expect((await post(agentToken, "{nope")).status).toBe(400);
    for (const body of ["[]", "null", "1", '"x"', "{}", "[1]", "[[]]", '{"jsonrpc":"2.0","id":1,"method":["tools/call"]}', '{"jsonrpc":"2.0","id":1,"method":"resources/list"}']) {
      const r = (await (await post(agentToken, body)).json()) as any;
      expect((Array.isArray(r) ? r[0] : r).error.code).toBeLessThan(-32000);
    }
    for (const params of [undefined, [], { name: 1 }, { name: "propose", arguments: [] }, { name: "propose", arguments: "as" }, { name: "propose", arguments: null }]) {
      const r = (await (await post(agentToken, { jsonrpc: "2.0", id: 1, method: "tools/call", params })).json()) as any;
      expect(r.error.code).toBe(-32602);
    }
    expect((await post(agentToken, JSON.stringify(message("list_people", { x: "y".repeat(5 * 1024 * 1024) })))).status).toBe(413);
  });

  test("other sites and other methods are refused", async () => {
    expect((await post(agentToken, message("list_people"), { origin: "https://evil.example" })).status).toBe(403);
    expect((await post(agentToken, message("list_people"), { origin: "http://test" })).status).toBe(200);
    expect((await post(agentToken, "", {}, "GET")).status).toBe(405);
  });
});

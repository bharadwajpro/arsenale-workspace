import { afterAll, beforeAll, expect, test } from "bun:test";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpServer, DEFAULTS_DIR, Engine, seedDefaults, SqliteStorage } from "@arsenale/server";
import type { Proposal } from "@arsenale/spec";
import { Arsenale } from "../src/arsenale";
import { startWorker, type Worker } from "../src/runner";

let engine: Engine;
let server: ReturnType<typeof Bun.serve>;
const timers: ReturnType<typeof setInterval>[] = [];

beforeAll(async () => {
  engine = new Engine({ storage: new SqliteStorage(":memory:") });
  await seedDefaults(engine, DEFAULTS_DIR);
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await createMcpServer(engine).connect(transport);
      return transport.handleRequest(req);
    },
  });
});
afterAll(() => {
  timers.forEach(clearInterval);
  server.stop(true);
});

async function until<T>(what: string, fn: () => Promise<T | undefined | false>, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await Bun.sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

test("an agent claims, answers, revises after a rejection and completes after approval", async () => {
  const ada = await engine.createPerson({ type: "system" }, { name: "Ada", roles: [{ personaId: "product-manager" }] });
  const seen: string[][] = [];
  const fake: Worker = {
    id: "fake",
    name: "Fake",
    description: "test",
    handles: ["research"],
    work: async (p: Proposal) => ({ kind: "report", title: `Answer: ${p.title}`, content: { format: "markdown", body: "v1" }, risk: "low" }),
    revise: async (_p, _a, feedback) => {
      seen.push(feedback);
      return { kind: "report", title: "Answer v2", content: { format: "markdown", body: "v2" }, risk: "low" };
    },
    finish: async () => "done and dusted",
  };
  const arsenale = new Arsenale(`${server.url}mcp`);
  await arsenale.ensureAgent({ id: fake.id, name: fake.name, description: fake.description, handles: fake.handles });
  await arsenale.ensureAgent({ id: fake.id, name: fake.name, description: fake.description, handles: fake.handles }); // idempotent
  timers.push(startWorker(fake, arsenale.forAgent(fake.id), 30));

  const p = await engine.createProposal({ type: "person", id: ada.id }, { kind: "research", title: "Why?" });
  // A kind it doesn't handle stays open.
  const other = await engine.createProposal({ type: "person", id: ada.id }, { kind: "improvement", title: "Not mine", systems: ["a/b"] });

  const v1 = await until("first artifact", async () => (await engine.listArtifacts({ proposalId: p.id }))[0]);
  expect(v1.title).toBe("Answer: Why?");
  expect((await engine.getProposal(p.id)).claimedBy).toBe("fake");

  await engine.reviewArtifact({ type: "person", id: ada.id }, v1.id, { verdict: "reject", comment: "Go deeper" });
  const v2 = await until("revision", async () => (await engine.listArtifacts({ proposalId: p.id })).find((a) => a.revision === 2));
  expect(v2.supersedes).toBe(v1.id);
  expect(seen).toEqual([["Go deeper"]]);

  await engine.reviewArtifact({ type: "person", id: ada.id }, v2.id, { verdict: "approve" });
  const done = await until("completion", async () => {
    const cur = await engine.getProposal(p.id);
    return cur.status === "completed" && cur;
  });
  expect(done.closedReason).toBe("done and dusted");
  expect((await engine.getProposal(other.id)).status).toBe("open");
});

test("a failure is reported as a note and not retried", async () => {
  const bo = await engine.createPerson({ type: "system" }, { name: "Bo", roles: [{ personaId: "product-manager" }] });
  let attempts = 0;
  const broken: Worker = {
    id: "broken",
    name: "Broken",
    description: "test",
    handles: ["broken_kind"],
    work: async () => {
      attempts++;
      throw new Error("no repository given");
    },
    revise: async () => {
      throw new Error("unreachable");
    },
  };
  const arsenale = new Arsenale(`${server.url}mcp`);
  await arsenale.ensureAgent({ id: broken.id, name: broken.name, description: broken.description, handles: broken.handles });
  timers.push(startWorker(broken, arsenale.forAgent(broken.id), 30));
  const p = await engine.createProposal({ type: "person", id: bo.id }, { kind: "broken_kind", title: "Doomed" });
  const note = await until("failure note", async () => (await engine.listArtifacts({ proposalId: p.id }))[0]);
  expect(note.kind).toBe("note");
  expect(note.status).toBe("approved"); // notes need no review
  expect(note.summary).toContain("no repository given");
  await Bun.sleep(200);
  expect(attempts).toBe(1);
});

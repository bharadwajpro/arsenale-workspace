/** Delegates through the real `/mcp` endpoint and its tokens, with a stand-in for Claude Code. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULTS_DIR, Engine, seedDefaults, SqliteStorage } from "@arsenale/server";
import type { Person } from "@arsenale/spec";
import { Auth } from "../../workspace/src/auth";
import { createMcpHandler } from "../../workspace/src/mcp-auth";
import { Arsenale } from "../src/arsenale";
import { delegates, parseAnswer, readDelegateTokens, recommend, startDelegates } from "../src/delegates";
import type { Job } from "../src/terminal";

const PR = "https://github.com/acme/app/pull/7";
let dir: string, engine: Engine, server: ReturnType<typeof Bun.serve>, ada: Person, token: string, agentToken: string;
let jobs: Job[], forgotten: string[], answer: (job: Job) => string | Promise<string>;

const connect = (t: string) => new Arsenale(`${server.url}mcp`, t);
const make = (o = {}) =>
  delegates({
    terminal: { run: async (job) => (jobs.push(job), answer(job)), forget: (p) => void forgotten.push(p) },
    projects: () => [{ name: "app", directory: dir }],
    workdir: join(dir, "empty"),
    diff: async () => "+ the real change",
    ...o,
  });
const says = (o: object) => () => `\`\`\`json\n${JSON.stringify({ verdict: "approve", confidence: 0.95, rationale: "Small and tested.", ...o })}\n\`\`\``;
const turnOn = (kind: "decision" | "prioritization", o = {}) => engine.updateDelegate({ type: "person", id: ada.id }, ada.id, kind, { enabled: true, instructions: "Approve small tested changes.", ...o });
const queue = async () => (await engine.queue(ada.id)).items;

async function submit(o = {}) {
  const p = await engine.createProposal({ type: "person", id: ada.id }, { kind: "improvement", title: "Faster search", systems: ["app"] });
  const bot = { type: "agent" as const, id: "bot" };
  await engine.claimProposal(bot, p.id);
  const a = await engine.submitArtifact(bot, p.id, { kind: "change", title: "Faster search", summary: "Adds an index", content: { format: "link", url: PR }, risk: "low", ...o });
  await engine.idle();
  return a;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "arsenale-delegates-"));
  engine = new Engine({ storage: new SqliteStorage(":memory:") });
  await seedDefaults(engine, DEFAULTS_DIR);
  const auth = new Auth();
  ada = await engine.createPerson({ type: "system" }, { name: "Ada", roles: [{ personaId: "software-engineer" }, { personaId: "product-manager" }] });
  await engine.registerAgent({ type: "system" }, { id: "bot", name: "Bot", handles: ["improvement"] });
  token = (await auth.createToken("personal", "delegates", ada.id)).token;
  agentToken = (await auth.createToken("agent", "agents", null)).token;
  const handle = createMcpHandler(engine, auth);
  server = Bun.serve({ port: 0, fetch: handle });
  jobs = [];
  forgotten = [];
  answer = says({});
});
afterEach(() => server.stop(true));

test("the decision delegate reads the whole change and only recommends", async () => {
  await turnOn("decision");
  const a = await submit();
  expect((await queue())[0]!.state).toBe("delegate_pending");
  const run = make();
  await run(connect(token));

  expect(jobs.length).toBe(1);
  expect(jobs[0]!.cwd).toBe(dir);
  expect(jobs[0]!.files!["change.diff"]).toBe("+ the real change");
  expect(jobs[0]!.files!["task.md"]).toContain("Approve small tested changes.");
  expect(jobs[0]!.prompt).not.toContain("Approve small tested changes."); // others can see the prompt
  expect(jobs[0]!.tools).toEqual(["Read", "Glob", "Grep"]);

  // Sure, allowed and told to approve, it still leaves the decision.
  expect((await engine.getArtifact(a.id)).status).toBe("in_review");
  expect(await engine.listReviews(a.id)).toEqual([]);
  expect((await queue())[0]).toMatchObject({ state: "awaiting_human", deferredBecause: "It recommends approving. Small and tested." });
  expect((await engine.delegateRuns(ada.id, "decision"))[0]).toMatchObject({ outcome: "defer", confidence: 0.95 });
  expect(forgotten).toEqual([jobs[0]!.id]);

  await run(connect(token));
  expect(jobs.length).toBe(1);
});

test("it looks at what was already waiting when it is turned on or changed", async () => {
  await submit();
  const run = make();
  await run(connect(token));
  expect(jobs).toEqual([]);
  await turnOn("decision");
  await run(connect(token));
  expect(jobs.length).toBe(1);
  await turnOn("decision", { instructions: "Be strict." });
  await run(connect(token));
  expect(jobs.length).toBe(2);
});

test("limits, unreadable links and failures leave it to the person, with the reason", async () => {
  await turnOn("decision");
  await submit({ risk: "high" });
  await submit({ content: { format: "link", url: "https://example.com/x" } });
  await make()(connect(token));
  expect(jobs).toEqual([]);
  expect((await queue()).map((i) => i.deferredBecause).sort()).toEqual(["It has no recommendation: it can only open links to GitHub pull requests.", "risk high is above the delegate's limit (low)"]);

  await submit({ title: "Third" });
  answer = () => {
    throw new Error("the tab was closed");
  };
  await make()(connect(token));
  expect((await queue()).find((i) => i.artifact.title === "Third")).toMatchObject({ state: "awaiting_human", deferredBecause: "It couldn't look at this: the tab was closed" });
});

test("an answer from before the delegate changed is dropped", async () => {
  await turnOn("decision");
  await submit();
  answer = async () => {
    await turnOn("decision", { instructions: "Approve nothing." });
    return says({})();
  };
  await make()(connect(token));
  expect((await queue())[0]!.deferredBecause).toBeUndefined();
  answer = says({ verdict: "reject", rationale: "Not wanted." });
  await make()(connect(token));
  expect((await queue())[0]!.deferredBecause).toBe("It recommends requesting changes. Not wanted.");
});

test("the prioritization delegate ranks once per change", async () => {
  const a = await submit();
  const b = await submit({ title: "Second" });
  await turnOn("prioritization", { limits: { rankQueue: true, setProposalPriority: false } });
  const items = await queue();
  const idOf = (artifact: string) => items.find((i) => i.artifactId === artifact)!.id;
  answer = () => JSON.stringify({ items: [{ id: idOf(b.id), level: "p0", reason: "Urgent" }, { id: idOf(a.id), level: "p2", reason: "Normal" }] });
  const run = make();
  await run(connect(token));
  await run(connect(token));
  await make()(connect(token)); // after a restart
  expect(jobs.length).toBe(1);
  expect(jobs[0]!.cwd).toBe(join(dir, "empty"));
  const after = await engine.queue(ada.id);
  expect(after.orderedBy).toBe("delegate");
  expect(after.items.map((i) => [i.artifactId, i.priority?.level])).toEqual([[b.id, "p0"], [a.id, "p2"]]);

  await submit({ title: "Third" });
  await run(connect(token));
  expect(jobs.length).toBe(2);
});

test("delegates that are off do nothing, and an agent token can't run them", async () => {
  await submit();
  await make()(connect(token));
  expect(jobs).toEqual([]);
  await expect(make()(connect(agentToken))).rejects.toThrow(/agent token can't use get_delegates/);
});

test("each person's delegates run on their own", async () => {
  const seen: string[] = [];
  const timer = startDelegates(
    async (api) => {
      const t = (api as unknown as { t: string }).t;
      seen.push(t);
      if (t === "stuck") await new Promise(() => {});
    },
    (t) => ({ t }) as never,
    () => ["stuck", "fine"],
    5,
  );
  await Bun.sleep(60);
  clearInterval(timer);
  expect(seen.filter((t) => t === "stuck").length).toBe(1);
  expect(seen.filter((t) => t === "fine").length).toBeGreaterThan(1);
});

test("tokens come from a file only its owner can read", () => {
  const file = join(dir, "delegate-tokens");
  const env = { ARSENALE_DELEGATE_TOKENS_FILE: file };
  expect(readDelegateTokens(env)).toEqual([]);
  writeFileSync(file, "# Ada\none\n\n two \none\n", { mode: 0o600 });
  expect(readDelegateTokens(env)).toEqual(["one", "two"]);
  chmodSync(file, 0o644);
  expect(() => readDelegateTokens(env)).toThrow(/chmod 600/);
});

test("answers are read with or without a fence, and must be complete", () => {
  expect(parseAnswer('Here:\n```json\n{"a": 1}\n```')).toEqual({ a: 1 });
  expect(parseAnswer('I think {"a": 1} is right')).toEqual({ a: 1 });
  expect(() => parseAnswer("no")).toThrow();
  expect(() => recommend({ verdict: "approve", rationale: "x" })).toThrow();
  expect(() => recommend({ verdict: "merge", confidence: 1, rationale: "x" })).toThrow();
  expect(recommend({ verdict: "approve", confidence: 1, rationale: "x" }).verdict).toBe("defer");
});

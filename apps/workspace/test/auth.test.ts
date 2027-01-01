import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as path } from "node:path";
import { Database } from "bun:sqlite";
import { SqliteStorage } from "@arsenale/server";
import { Auth } from "../src/auth";
import { PASSWORD, SYSTEM, workspace, type TestWorkspace } from "./helpers";

const DAY = 86_400_000;
let w: TestWorkspace;
let call: TestWorkspace["call"];
beforeEach(async () => {
  w = await workspace();
  call = w.call;
});

const signIn = (login: string, password = PASSWORD, extra: { headers?: Record<string, string>; peer?: string } = {}) => call("POST", "/api/auth/sign-in", { body: { login, password }, ...extra });

describe("setup", () => {
  test("closes for good once a password exists, and stops listing people", async () => {
    await w.setup();
    expect((await call("GET", "/api/auth")).data).toEqual({ state: "signed_out" });
    const again = await call("POST", "/api/auth/setup", { body: { name: "Eve", personaIds: ["product-manager"], password: PASSWORD } });
    expect(again.status).toBe(409);
    expect((await w.engine.listPeople()).map((p) => p.name)).toEqual(["Ada"]);
  });

  test("of two at the same time, one wins and the other leaves nothing behind", async () => {
    const one = (name: string) => call("POST", "/api/auth/setup", { body: { name, personaIds: ["product-manager"], password: PASSWORD } });
    const results = await Promise.all([one("Ada"), one("Eve"), one("Mallory")]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(await w.engine.listPeople()).toHaveLength(1);
  });

  test("someone already in the workspace picks themself", async () => {
    const ada = await w.engine.createPerson(SYSTEM, { name: "Ada", email: "ada@example.com", roles: [{ personaId: "product-manager" }] });
    expect((await call("GET", "/api/auth")).data.people).toEqual([{ id: ada.id, name: "Ada" }]);
    const r = await call("POST", "/api/auth/setup", { body: { personId: ada.id, password: PASSWORD } });
    expect(r.status).toBe(201);
    expect((await call("GET", "/api/auth", { as: w.cookieOf(r) })).data).toMatchObject({ state: "signed_in", person: { id: ada.id } });
    expect(await w.engine.listPeople()).toHaveLength(1);
  });

  test("a failed setup can be tried again", async () => {
    const attempt = (body: object) => call("POST", "/api/auth/setup", { body });
    expect((await attempt({ name: "Ada", personaIds: ["product-manager"], password: "short" })).status).toBe(400);
    expect((await attempt({ name: "Ada", personaIds: [], password: PASSWORD })).status).toBe(400);
    expect((await attempt({ name: "Ada", personaIds: ["product-manager"], password: PASSWORD })).status).toBe(201);
  });
});

describe("sessions", () => {
  test("everything but the sign-in routes needs one", async () => {
    await w.setup();
    for (const [method, p] of [
      ["GET", "/api/workspace"],
      ["GET", "/api/events"],
      ["GET", "/api/people"],
      ["POST", "/api/people"],
      ["GET", "/api/proposals"],
      ["GET", "/api/queue"],
      ["GET", "/api/delegates"],
      ["PATCH", "/api/delegates/decision"],
      ["GET", "/api/tokens"],
      ["POST", "/api/tokens"],
      ["POST", "/api/auth/password"],
      ["POST", "/api/auth/sign-out"],
      ["GET", "/api/nope"],
    ] as const) {
      expect([p, (await call(method, p, method === "GET" ? {} : { body: {} })).status]).toEqual([p, 401]);
      expect((await call(method, p, { as: "arsenale_session=made-up", body: method === "GET" ? undefined : {} })).status).toBe(401);
    }
  });

  test("sign in by name or email, and out", async () => {
    const ada = await w.engine.createPerson(SYSTEM, { name: "Ada", email: "ada@example.com", roles: [{ personaId: "product-manager" }] });
    await call("POST", "/api/auth/setup", { body: { personId: ada.id, password: PASSWORD } });
    expect((await signIn("ADA@example.com")).status).toBe(201);
    const r = await signIn(" ada ");
    expect(r.status).toBe(201);
    const as = w.cookieOf(r);
    expect((await call("GET", "/api/workspace", { as })).status).toBe(200);
    const out = await call("POST", "/api/auth/sign-out", { as });
    expect(out.setCookie).toContain("Max-Age=0");
    expect((await call("GET", "/api/workspace", { as })).status).toBe(401);
  });

  test("a wrong password and an unknown person look the same", async () => {
    const ada = await w.setup();
    await call("POST", "/api/people", { as: ada.as, body: { name: "Bob", personaIds: ["software-engineer"] } });
    const wrong = await signIn("Ada", "not the password");
    expect(wrong.status).toBe(401);
    expect((await signIn("Nobody")).data).toEqual(wrong.data);
    expect((await signIn("Bob")).data).toEqual(wrong.data); // added, but hasn't joined
  });

  test("people who share a name are told apart by password", async () => {
    const ada = await w.setup("Sam");
    const other = await w.join(ada.as, "Sam", ["software-engineer"]);
    expect((await signIn("Sam")).data.person.id).toBe(ada.id);
    expect((await signIn("Sam", `${PASSWORD} Sam`)).data.person.id).toBe(other.id);
  });

  test("the cookie is HttpOnly and Lax, and Secure only over https", async () => {
    await w.setup();
    const plain = (await signIn("Ada")).setCookie;
    for (const part of ["HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=2592000"]) expect(plain).toContain(part);
    expect(plain).not.toContain("Secure");
    expect((await signIn("Ada", PASSWORD, { headers: { "x-forwarded-proto": "https" } })).setCookie).toContain("; Secure");
  });

  test("a session ends after 30 days", async () => {
    const ada = await w.setup();
    w.clock.now += 29 * DAY;
    expect((await call("GET", "/api/workspace", { as: ada.as })).status).toBe(200);
    w.clock.now += 2 * DAY;
    expect((await call("GET", "/api/workspace", { as: ada.as })).status).toBe(401);
  });

  test("changing the password signs out the other sessions, not this one", async () => {
    const ada = await w.setup();
    const other = w.cookieOf(await signIn("Ada"));
    const change = (current: string, next: string) => call("POST", "/api/auth/password", { as: ada.as, body: { current, next } });
    expect((await change("wrong password", "another password")).status).toBe(403);
    expect((await change(PASSWORD, "short")).status).toBe(400);
    expect((await change(PASSWORD, "another password")).status).toBe(201);
    expect((await call("GET", "/api/workspace", { as: other })).status).toBe(401);
    expect((await call("GET", "/api/workspace", { as: ada.as })).status).toBe(200);
    expect((await signIn("Ada")).status).toBe(401);
    expect((await signIn("Ada", "another password")).status).toBe(201);
  });

  test("deactivating a person ends their sessions and stops them signing in", async () => {
    const ada = await w.setup();
    const bob = await w.join(ada.as, "Bob", ["software-engineer"]);
    const off = await w.engine.updatePerson(SYSTEM, bob.id, { active: false, rev: 1 });
    expect((await call("GET", "/api/workspace", { as: bob.as })).status).toBe(401);
    expect((await signIn("Bob", `${PASSWORD} Bob`)).status).toBe(401);
    // Coming back doesn't revive the old session.
    await w.engine.updatePerson(SYSTEM, bob.id, { active: true, rev: off.rev });
    expect((await call("GET", "/api/workspace", { as: bob.as })).status).toBe(401);
  });

  test("live updates stop when the session ends", async () => {
    const ada = await w.setup();
    const res = await w.handle(new Request("http://test/api/events", { headers: { cookie: ada.as } }));
    const reader = res.body!.getReader();
    const read = async () => {
      const r = await reader.read();
      return r.done ? undefined : new TextDecoder().decode(r.value);
    };
    expect(await read()).toContain("connected");
    await w.engine.createProposal({ type: "person", id: ada.id }, { kind: "research", title: "One" });
    expect(await read()).toContain("proposal.created");
    await call("POST", "/api/auth/sign-out", { as: ada.as });
    await w.engine.createProposal({ type: "person", id: ada.id }, { kind: "research", title: "Two" });
    expect(await read()).toBeUndefined();
  });
});

describe("failed attempts", () => {
  const wrong = async (n: number, peer?: string) => {
    for (let i = 0; i < n; i++) await signIn("Ada", "not the password", { peer });
  };

  test("are limited, also when sent at once, and the limit ends by itself", async () => {
    await w.setup();
    const results = await Promise.all(Array.from({ length: 15 }, () => signIn("Ada", "not the password")));
    expect(results.filter((r) => r.status === 401)).toHaveLength(10);
    expect(results.filter((r) => r.status === 429)).toHaveLength(5);
    w.clock.now += 10 * 60_000;
    expect((await signIn("Ada")).status).toBe(429); // refused attempts don't extend it
    w.clock.now += 6 * 60_000;
    expect((await signIn("Ada")).status).toBe(201);
  });

  test("from one address don't lock the person out at another", async () => {
    await w.setup();
    await wrong(11, "203.0.113.9");
    expect((await signIn("Ada", PASSWORD, { peer: "203.0.113.9" })).status).toBe(429);
    expect((await signIn("Ada", PASSWORD, { peer: "198.51.100.1" })).status).toBe(201);
    // Behind a proxy on this machine, the address is the one the proxy added.
    const via = (chain: string) => ({ peer: "127.0.0.1", headers: { "x-forwarded-for": chain } });
    expect((await signIn("Ada", PASSWORD, via("198.51.100.1, 203.0.113.9"))).status).toBe(429);
    expect((await signIn("Ada", PASSWORD, via("203.0.113.9, 198.51.100.1"))).status).toBe(201);
    // Anyone else's claim about forwarding is ignored.
    expect((await signIn("Ada", PASSWORD, { peer: "203.0.113.9", headers: { "x-forwarded-for": "198.51.100.1" } })).status).toBe(429);
  });
});

describe("one-time links", () => {
  const invite = async (as: string) => (await call("POST", "/api/people", { as, body: { name: "Bob", personaIds: ["software-engineer"] } })).data;
  const join = (code: string) => call("POST", "/api/auth/join", { body: { code, password: PASSWORD } });
  const check = (code: string) => call("POST", "/api/auth/join/check", { body: { code } });

  test("work once", async () => {
    const ada = await w.setup();
    const { code, person } = await invite(ada.as);
    expect((await check(code)).data).toEqual({ name: "Bob" });
    expect((await call("POST", "/api/auth/join", { body: { code, password: "short" } })).status).toBe(400); // doesn't use it up
    const results = await Promise.all([join(code), join(code)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 410]);
    const as = w.cookieOf(results.find((r) => r.status === 201)!);
    expect((await call("GET", "/api/auth", { as })).data.person.id).toBe(person.id);
    expect((await check(code)).status).toBe(410);
  });

  test("expire after 7 days", async () => {
    const ada = await w.setup();
    const { code } = await invite(ada.as);
    w.clock.now += 7 * DAY + 1;
    expect((await check(code)).status).toBe(410);
    expect((await join(code)).status).toBe(410);
  });

  test("a fresh one replaces the old one, until they join", async () => {
    const ada = await w.setup();
    const { code, person } = await invite(ada.as);
    expect((await call("GET", "/api/people", { as: ada.as })).data.map((p: any) => [p.name, p.joined])).toEqual([["Ada", true], ["Bob", false]]);
    const fresh = await call("POST", `/api/people/${person.id}/invite`, { as: ada.as });
    expect((await join(code)).status).toBe(410);
    expect((await join(fresh.data.code)).status).toBe(201);
    expect((await call("POST", `/api/people/${person.id}/invite`, { as: ada.as })).status).toBe(409);
    expect((await call("POST", `/api/people/${ada.id}/invite`, { as: ada.as })).status).toBe(409);
  });

  test("a deactivated person can't use theirs", async () => {
    const ada = await w.setup();
    const { code, person } = await invite(ada.as);
    await w.engine.updatePerson(SYSTEM, person.id, { active: false, rev: 1 });
    expect((await join(code)).status).toBe(410);
  });

  test("a reset link replaces the password and ends the sessions", async () => {
    const ada = await w.setup();
    const code = await w.auth.createInvite(ada.id, { reset: true });
    expect((await signIn("Ada")).status).toBe(201); // nothing changes until it is used
    expect((await call("POST", "/api/auth/join", { body: { code, password: "brand new password" } })).status).toBe(201);
    expect((await call("GET", "/api/workspace", { as: ada.as })).status).toBe(401);
    expect((await signIn("Ada")).status).toBe(401);
    expect((await signIn("Ada", "brand new password")).status).toBe(201);
  });
});

describe("requests from other sites", () => {
  test("are refused when they would change something", async () => {
    const ada = await w.setup();
    const post = (headers: Record<string, string>) => call("POST", "/api/proposals", { as: ada.as, headers, body: { kind: "research", title: "x" } }).then((r) => r.status);
    expect(await post({ origin: "https://evil.example" })).toBe(403);
    expect(await post({ origin: "null" })).toBe(403);
    expect(await post({ origin: "http://test:8080" })).toBe(403);
    expect(await post({ origin: "http://test" })).toBe(201);
    expect(await post({ host: "work.example:443", origin: "https://work.example" })).toBe(201);
    expect(await post({ host: "127.0.0.1:4000", "x-forwarded-host": "work.example", origin: "https://work.example" })).toBe(201);
    expect(await post({ host: "127.0.0.1:4000", "x-forwarded-host": "work.example", origin: "https://evil.example" })).toBe(403);
    expect((await call("POST", "/api/auth/sign-in", { headers: { origin: "https://evil.example" }, body: { login: "Ada", password: PASSWORD } })).status).toBe(403);
    expect((await call("GET", "/api/proposals", { as: ada.as, headers: { origin: "https://evil.example" } })).status).toBe(200);
  });
});

test("large and malformed bodies are refused", async () => {
  const ada = await w.setup();
  expect((await call("POST", "/api/proposals", { as: ada.as, body: { kind: "research", title: "x", body: "y".repeat(2 * 1024 * 1024) } })).status).toBe(413);
  expect((await call("POST", "/api/auth/sign-in", { body: { login: "Ada", password: "y".repeat(20_000) } })).status).toBe(413);
  expect((await call("POST", "/api/proposals", { as: ada.as, body: [1] })).status).toBe(400);
  const res = await w.handle(new Request("http://test/api/auth/sign-in", { method: "POST", body: "{nope" }));
  expect(res.status).toBe(400);
});

describe("tokens", () => {
  test("people see agent tokens and only their own personal ones", async () => {
    const ada = await w.setup();
    const bob = await w.join(ada.as, "Bob", ["software-engineer"]);
    const create = (as: string, kind: string, name: string) => call("POST", "/api/tokens", { as, body: { kind, name } });
    const names = async (as: string) => (await call("GET", "/api/tokens", { as })).data.map((t: any) => t.name).sort();
    const hers = (await create(ada.as, "personal", "Ada's laptop")).data;
    const agents = (await create(ada.as, "agent", "Build machine")).data;
    expect((await create(ada.as, "admin", "x")).status).toBe(400);
    expect(await names(ada.as)).toEqual(["Ada's laptop", "Build machine"]);
    expect(await names(bob.as)).toEqual(["Build machine"]);
    expect(JSON.stringify((await call("GET", "/api/tokens", { as: ada.as })).data)).not.toContain(hers.token);

    expect((await call("DELETE", `/api/tokens/${hers.id}`, { as: bob.as })).status).toBe(404);
    expect(w.auth.tokenCaller(hers.token)).toEqual({ kind: "personal", personId: ada.id });
    expect((await call("DELETE", `/api/tokens/${agents.id}`, { as: bob.as })).status).toBe(200);
    expect(w.auth.tokenCaller(agents.token)).toBeUndefined();
  });
});

describe("on disk", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path(tmpdir(), "arsenale-auth-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("the agents' token file is private, kept while valid, and not replaced once revoked", async () => {
    const auth = new Auth(path(dir, "w.db"));
    const file = path(dir, "agent-token");
    await auth.ensureTokenFile(file);
    const token = readFileSync(file, "utf8").trim();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(auth.listTokens("x")[0]!.lastUsedAt).toBeNull();
    expect(auth.tokenCaller(token)).toEqual({ kind: "agent" });

    expect(await auth.ensureTokenFile(file)).toBeUndefined();
    expect(readFileSync(file, "utf8").trim()).toBe(token);

    await auth.revokeToken(auth.listTokens("x")[0]!.id, "x");
    expect(await auth.ensureTokenFile(file)).toContain("not valid");
    expect(auth.listTokens("x")).toEqual([]);

    rmSync(file);
    await auth.ensureTokenFile(file);
    expect(auth.tokenCaller(readFileSync(file, "utf8").trim())).toEqual({ kind: "agent" });

    // The one for delegates is another kind, and one can't stand in for the other.
    expect(await auth.ensureTokenFile(file, "delegate")).toContain("not valid");
    const delegate = path(dir, "delegate-token");
    await auth.ensureTokenFile(delegate, "delegate");
    expect(auth.tokenCaller(readFileSync(delegate, "utf8").trim())).toEqual({ kind: "delegate" });
    expect(await auth.ensureTokenFile(delegate, "delegate")).toBeUndefined();
    auth.close();
  });

  test("no secret is stored as is", async () => {
    const db = path(dir, "w.db");
    const auth = new Auth(db);
    await auth.setFirstPassword("per_1", await Bun.password.hash(PASSWORD));
    const secrets = [PASSWORD, await auth.createSession("per_1"), await auth.createInvite("per_2"), (await auth.createToken("personal", "t", "per_1")).token];
    const raw = new Database(db);
    const all = JSON.stringify(["auth_passwords", "auth_sessions", "auth_invites", "auth_tokens"].map((t) => raw.query(`SELECT * FROM ${t}`).all()));
    for (const s of secrets) expect(all).not.toContain(s);
    raw.close();
    auth.close();
  });

  test("a write waits for the engine's transaction on the same file", async () => {
    const db = path(dir, "w.db");
    const storage = new SqliteStorage(db);
    const auth = new Auth(db);
    const slow = storage.transaction(() => Bun.sleep(300));
    await Bun.sleep(10);
    const session = await auth.createSession("per_1");
    await slow;
    expect(auth.sessionPerson(session)).toBe("per_1");
    auth.close();
  });

  test("reset-password prints a working link", async () => {
    const db = path(dir, "w.db");
    const storage = new SqliteStorage(db);
    const at = new Date().toISOString();
    const person = (id: string, name: string, email: string) => storage.collection<any>("people").insert({ id, name, email, roles: [{ personaId: "x" }], active: true, createdAt: at, updatedAt: at, rev: 1 });
    await person("per_1", "Ada Example", "ada@example.com");
    await person("per_2", "Sam", "sam1@example.com");
    await person("per_3", "Sam", "sam2@example.com");
    const auth = new Auth(db);
    const reset = async (...args: string[]) => {
      const p = Bun.spawn([process.execPath, path(import.meta.dir, "../src/reset-password.ts"), ...args], { env: { ...process.env, ARSENALE_DB: db }, stdout: "pipe", stderr: "pipe" });
      return { code: await p.exited, out: await new Response(p.stdout).text(), err: await new Response(p.stderr).text() };
    };
    for (const who of ["ada example", "ADA@example.com", "per_1"]) {
      const r = await reset(who);
      expect(r.code).toBe(0);
      expect(auth.invitedPerson(/#\/join\/(\S+)/.exec(r.out)![1]!)).toBe("per_1");
    }
    const two = await reset("Sam");
    expect(two.code).toBe(1);
    expect(two.err).toContain("per_3");
    expect((await reset("Nobody")).code).toBe(1);
    auth.close();
  });
});

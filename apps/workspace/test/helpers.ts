import { DEFAULTS_DIR, Engine, seedDefaults, SqliteStorage } from "@arsenale/server";
import type { Person } from "@arsenale/spec";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createApi } from "../src/api";
import { Auth } from "../src/auth";
import { Projects } from "../src/projects";

export const PASSWORD = "correct horse";
export const SYSTEM = { type: "system" } as const;

export async function workspace() {
  const clock = { now: Date.now() };
  const engine = new Engine({ storage: new SqliteStorage(":memory:") });
  await seedDefaults(engine, DEFAULTS_DIR);
  const auth = new Auth(":memory:", () => clock.now);
  const handle = createApi(engine, auth, new Projects(path.join(mkdtempSync(path.join(tmpdir(), "arsenale-test-")), "projects.json")));

  /** Call the API. `as` is a session cookie, as `cookieOf` and `join` return it. */
  const call = async <T = any>(method: string, path: string, opts: { as?: string; body?: unknown; headers?: Record<string, string>; peer?: string } = {}) => {
    const res = await handle(
      new Request(`http://test${path}`, {
        method,
        headers: { "content-type": "application/json", ...(opts.as ? { cookie: opts.as } : {}), ...opts.headers },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      }),
      opts.peer,
    );
    return { status: res.status, data: (await res.json()) as T, setCookie: res.headers.get("set-cookie") ?? "" };
  };
  const cookieOf = (r: { setCookie: string }) => r.setCookie.split(";")[0]!;

  const setup = async (name = "Ada", personaIds = ["product-manager"]) => {
    const r = await call<{ person: Person }>("POST", "/api/auth/setup", { body: { name, personaIds, password: PASSWORD } });
    return { ...r.data.person, as: cookieOf(r) };
  };
  /** Add a person as someone who is signed in, and let them join. */
  const join = async (as: string, name: string, personaIds: string[]) => {
    const added = await call<{ person: Person; code: string }>("POST", "/api/people", { as, body: { name, personaIds } });
    const r = await call("POST", "/api/auth/join", { body: { code: added.data.code, password: `${PASSWORD} ${name}` } });
    return { ...added.data.person, as: cookieOf(r) };
  };
  return { engine, auth, handle, call, cookieOf, setup, join, clock };
}
export type TestWorkspace = Awaited<ReturnType<typeof workspace>>;

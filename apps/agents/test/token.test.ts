import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arsenale } from "../src/arsenale";
import { readDelegateToken, readToken } from "../src/token";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "arsenale-token-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("the token comes from ARSENALE_TOKEN, then the file", () => {
  writeFileSync(join(dir, "agent-token"), "from-db-dir\n");
  writeFileSync(join(dir, "other"), "from-file\n");
  const ARSENALE_DB = join(dir, "workspace.db");
  expect(readToken({ ARSENALE_DB })).toBe("from-db-dir");
  expect(readToken({ ARSENALE_DB, ARSENALE_TOKEN_FILE: join(dir, "other") })).toBe("from-file");
  expect(readToken({ ARSENALE_DB, ARSENALE_TOKEN: "given" })).toBe("given");
  expect(() => readToken({ ARSENALE_TOKEN_FILE: join(dir, "missing") })).toThrow(/no agent token: can't read .*missing.*Settings/);
});

test("the client sends the token, and says what to do when it is refused", async () => {
  const seen: (string | null)[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      seen.push(req.headers.get("authorization"));
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "no" } }, { status: 401 });
    },
  });
  await expect(new Arsenale(`${server.url}mcp`, "secret").call("list_agents")).rejects.toThrow(/refused the token.*Settings/);
  expect(seen[0]).toBe("Bearer secret");
  server.stop(true);
});

test("the delegate token comes from its file, and may be missing", () => {
  const ARSENALE_DB = join(dir, "workspace.db");
  expect(readDelegateToken({ ARSENALE_DB })).toBeUndefined();
  writeFileSync(join(dir, "delegate-token"), "for-delegates\n");
  expect(readDelegateToken({ ARSENALE_DB })).toBe("for-delegates");
});

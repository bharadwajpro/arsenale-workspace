/** What the builder refuses to send to GitHub. The secrets are put together here, so this file holds none. */
import { beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sh } from "../src/sh";
import { readPrivate, sweep, withoutPaths } from "../src/sweep";

const HOME = "/home/ada";
let dir: string;
const git = (...args: string[]) => sh(["git", "-c", "user.name=T", ...args], { cwd: dir });
const commit = async (files: Record<string, string>, message = "change") => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  await git("add", "-A", "-f");
  await git("commit", "-q", "-m", message);
};
/** What the sweep says, or "" if all is well. */
const check = (texts = {}, listed: string[] = []) => sweep(git, texts, { private: listed, home: HOME }).then(
  () => "",
  (e: Error) => e.message,
);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "arsenale-sweep-"));
  await git("init", "-q", "-b", "main");
  await git("config", "user.email", "ada@lovelace.test");
  await commit({ "README.md": "app\n" }, "start");
  await git("update-ref", "refs/remotes/origin/main", "HEAD");
});

test("finds secrets, and says where without repeating them", async () => {
  const secrets = {
    "a private key": `-----BEGIN OPENSSH ${"PRIVATE"} KEY-----`,
    "a GitHub token": `ghp_${"a1".repeat(18)}`,
    "an Anthropic key": `sk-ant-${"a1".repeat(20)}`,
    "an OpenAI key": `sk-proj-${"a1".repeat(20)}`,
    "an AWS access key": `AKIA${"A1".repeat(8)}`,
    "a Google API key": `AIza${"a".repeat(35)}`,
    "a Slack token": `xoxb-${"1".repeat(12)}`,
    "a Stripe key": `sk_live_${"a1".repeat(12)}`,
    "an npm token": `npm_${"a1".repeat(18)}`,
    "an Arsenale token": `arsenale_agent_${"a".repeat(43)}`,
    "a password in a URL": `postgres://app:${"hunter22"}@db.example.com/app`,
  };
  await commit({ "src/a b.ts": `one\n${Object.values(secrets).join("\n")}\n` });
  const message = await check();
  Object.entries(secrets).forEach(([what, secret], i) => {
    expect(message).toContain(`- src/a b.ts:${i + 2}: ${what}\n`.trimEnd());
    expect(message).not.toContain(secret);
  });
});

test("finds personal information in files, file names, messages and text", async () => {
  await commit({ "a.ts": `const dir = "${HOME}/app";\n`, "b.ts": "// ADA@lovelace.test\n", "Countess.md": "hi\n" }, "For the countess");
  const message = await check({ "the summary": "Ask the Countess." }, ["countess"]);
  expect(message).toContain("- a.ts:1: the path of your home directory");
  expect(message).toContain("- b.ts:1: your email address");
  expect(message).toContain("- a commit message: entry 1 of your private list");
  expect(message).toContain("- the summary: entry 1 of your private list");
  expect(message).toContain("- a file whose name is private: entry 1 of your private list");
  expect(message).not.toMatch(/countess/i);
});

test("looks at every commit that isn't on GitHub, and at none that is", async () => {
  await commit({ "a.ts": `${HOME}/x\n` });
  await commit({ "a.ts": "clean\n" });
  expect(await check()).toContain("a.ts:1");
  await git("update-ref", "refs/remotes/origin/main", "HEAD");
  await commit({ "a.ts": "cleaner\n" });
  expect(await check()).toBe("");
});

test("isn't fooled by what a repository or a file says", async () => {
  await commit({ ".gitattributes": "* -diff\n" });
  await commit({ "a.ts": `++ b/other.ts\n@@ -1 +1 @@\n${HOME}\n` });
  await commit({ "a.ts": `++ b/other.ts\n@@ -1 +1 @@\n${HOME}/y` });
  expect(await check()).toContain("- a.ts:3: the path of your home directory");
});

test("refuses files that hold secrets", async () => {
  await commit({ "app/.env.local": "A=1\n", ".env.example": "A=\n", id_rsa: "x\n" });
  const message = await check();
  expect(message).toContain("- app/.env.local: a file");
  expect(message).toContain("- id_rsa: a file");
  expect(message).not.toContain("example");
});

test("lets ordinary things through", async () => {
  await git("config", "--add", "user.email", "1+ada@users.noreply.github.com");
  await commit({ "a.ts": "const url = `postgres://app:${password}@db`; // /home/adam, token: string, 1+ada@users.noreply.github.com, scada\npostgres://postgres:postgres@localhost/test\n" });
  expect(await check({}, ["ada"])).toContain("entry 1"); // the whole word is there, in the address
  expect(await check({}, ["cad"])).toBe("");
});

test("shortens paths in the summary", () => {
  expect(withoutPaths(`See ${HOME}/app/src/a.ts:3 in ${HOME}/app, not ${HOME}. /home/adam stays.`, `${HOME}/app`, HOME)).toBe("See src/a.ts:3 in ~/app, not ~. /home/adam stays.");
});

test("reads the private list next to the database", () => {
  writeFileSync(join(dir, "private.txt"), "# mine\n\n +1 555 0100 \nada@home.test\n");
  expect(readPrivate({ ARSENALE_DB: join(dir, "workspace.db") })).toEqual(["+1 555 0100", "ada@home.test"]);
  expect(readPrivate({ ARSENALE_DB: join(dir, "none", "workspace.db") })).toEqual([]);
  expect(() => readPrivate({ ARSENALE_PRIVATE: join(dir, "none.txt") })).toThrow("can't read");
});

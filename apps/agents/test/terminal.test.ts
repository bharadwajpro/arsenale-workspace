/** The tab runner against a stand-in for `rex` that keeps its windows in a file. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rex, type Job } from "../src/terminal";

const PATH = process.env.PATH;
let root: string;
const windows = (): string[] => JSON.parse(readFileSync(join(root, "windows.json"), "utf8"));
const calls = () => readFileSync(join(root, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
const terminal = (o = {}) => rex({ root: join(root, "jobs"), cache: join(root, "cache"), pollMs: 5, ...o });
const job = (o: Partial<Job> = {}): Job => ({ id: "prp_1-r1", label: "Builder: it's \"fine\"", cwd: root, prompt: "Do it", allow: ["Read"], ...o });
const hook = (name: string, data: unknown, id = "prp_1-r1") => writeFileSync(join(root, "jobs", id, `${name}.json`), JSON.stringify(data));
async function opened(n = 1) {
  for (let i = 0; i < 400 && !(existsSync(join(root, "jobs", "prp_1-r1", "tab.json")) && windows().length >= n); i++) await Bun.sleep(5);
  expect(windows().length).toBe(n);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "arsenale-terminal-"));
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "windows.json"), "[]");
  writeFileSync(
    join(root, "bin", "rex"),
    `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2), file = ${JSON.stringify(join(root, "windows.json"))};
const all = JSON.parse(readFileSync(file, "utf8"));
appendFileSync(${JSON.stringify(join(root, "calls.jsonl"))}, JSON.stringify(args) + "\\n");
const add = () => { const id = "window:" + Math.random(); writeFileSync(file, JSON.stringify([...all, id])); return id; };
if (args[0] === "ls") console.log(JSON.stringify({ sessions: all.length ? [{ label: "arsenale" }] : [] }));
else if (args[0] === "new") console.log(JSON.stringify({ initial_windows: [{ window_id: add() }] }));
else if (args[1] === "new") console.log(JSON.stringify({ window_id: add() }));
else if (args[1] === "ls") console.log(JSON.stringify({ windows: all.map((window_id) => ({ window_id })) }));
else if (args[1] === "close") writeFileSync(file, JSON.stringify(all.filter((w) => w !== args.at(-1))));
`,
  );
  chmodSync(join(root, "bin", "rex"), 0o755);
  process.env.PATH = `${join(root, "bin")}:${PATH}`;
});
afterEach(() => {
  process.env.PATH = PATH;
});

test("opens a tab in the directory, returns the closing message and closes the tab", async () => {
  const done = terminal().run(job());
  await opened();
  const open = calls().find((c) => c[0] === "new")!;
  expect(open.slice(0, 6)).toEqual(["new", "arsenale", "--window", "Builder: it's \"fine\"", "--cwd", root]);
  expect(open.slice(-2)).toEqual(["--", "Do it"]);
  expect(JSON.parse(readFileSync(join(root, "jobs", "prp_1-r1", "settings.json"), "utf8")).permissions.allow).toEqual(["Read"]);
  hook("stop", { last_assistant_message: "Not yet", background_tasks: [{ id: 1 }] });
  await Bun.sleep(60);
  expect(windows().length).toBe(1);
  hook("stop", { last_assistant_message: "All done", background_tasks: [] });
  expect(await done).toBe("All done");
  expect(windows()).toEqual([]);
});

test("a second job gets its own tab in the same session, without taking the focus", async () => {
  const a = terminal().run(job());
  await opened();
  const b = terminal().run(job({ id: "prp_2-r1" }));
  await opened(2);
  expect(calls().find((c) => c[1] === "new")).toContain("--focus=false");
  while (!existsSync(join(root, "jobs", "prp_2-r1", "tab.json"))) await Bun.sleep(5);
  hook("stop", { last_assistant_message: "B" }, "prp_2-r1");
  hook("stop", { last_assistant_message: "A" });
  expect(await Promise.all([a, b])).toEqual(["A", "B"]);
});

test("running a job again picks up its tab, or its result", async () => {
  const first = terminal().run(job());
  await opened();
  const again = terminal().run(job());
  hook("stop", { last_assistant_message: "Once" });
  expect(await Promise.all([first, again])).toEqual(["Once", "Once"]);
  expect(await terminal().run(job())).toBe("Once");
  expect(calls().filter((c) => c.includes("new")).length).toBe(1);
  terminal().forget("prp_1-");
  expect(readdirSync(join(root, "jobs"))).toEqual([]);
});

test("a closed tab, an error and a timeout end the job and say how to look into it", async () => {
  const closed = terminal().run(job()).catch((e) => e.message);
  await opened();
  hook("started", { session_id: "abc" });
  writeFileSync(join(root, "windows.json"), "[]");
  expect(await closed).toMatch(/tab was closed.*claude --resume abc/s);

  const failed = terminal().run(job()).catch((e) => e.message);
  await opened();
  hook("failed", { error: "rate_limit" });
  expect(await failed).toContain("rate_limit");
  expect(windows()).toEqual([]);

  await expect(terminal({ timeoutMs: 30 }).run(job())).rejects.toThrow("was not done after");
  expect(windows()).toEqual([]);
});

test("says once when someone has to answer in the tab", async () => {
  const said: string[] = [];
  const done = terminal({ startMs: 20 }).run(job({ onAttention: async (m) => void said.push(m) }));
  await opened();
  await Bun.sleep(80);
  hook("attention", {});
  await Bun.sleep(40);
  hook("stop", { last_assistant_message: "ok" });
  await done;
  expect(said.length).toBe(1);
  expect(said[0]).toContain("trust the folder");
});

test("material goes in files that the tab may read, not on the command line", async () => {
  const done = terminal().run(job({ files: { "task.md": "private" }, tools: ["Read", "Glob"] }));
  await opened();
  const files = join(root, "jobs", "prp_1-r1", "files");
  const command = calls().find((c) => c[0] === "new")!;
  expect(command.slice(command.indexOf("--tools")).slice(0, 2)).toEqual(["--tools", "Read,Glob"]);
  const prompt = command.at(-1)!;
  expect(prompt).toContain(join(files, "task.md"));
  expect(prompt).not.toContain("private");
  expect(readFileSync(join(files, "task.md"), "utf8")).toBe("private");
  expect(JSON.parse(readFileSync(join(root, "jobs", "prp_1-r1", "settings.json"), "utf8")).permissions.additionalDirectories).toEqual([files]);
  hook("stop", { last_assistant_message: "ok" });
  await done;
});

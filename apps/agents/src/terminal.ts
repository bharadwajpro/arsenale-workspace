/**
 * Runs Claude Code in a tab of the Rex server on this machine, so people can watch it work and type
 * into it. Each job gets its own tab, is confined to its directory, and the tab is closed when the job ends.
 *
 * Claude Code runs interactively; its hooks write files that say how it is going. Rex owns the tab,
 * so a job survives a restart of the agents: running it again picks up the same tab, or its result.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { confine } from "./confine";
import { sh } from "./sh";

export type Job = {
  /** Names the job's files. The same id means the same piece of work. */
  id: string;
  /** The tab's name. */
  label: string;
  cwd: string;
  prompt: string;
  /** Material for the job, by file name. Claude Code is told where it is. Use it for what is long or private: others can see the prompt. */
  files?: Record<string, string>;
  /** Tools Claude Code may use without asking, and ones it may not use at all. */
  allow: string[];
  deny?: string[];
  /** The only built-in tools it gets. Unset gives it all but the denied ones. */
  tools?: string[];
  model?: string;
  /** Called at most once, when Claude Code seems to need someone to answer something in the tab. */
  onAttention?: (message: string) => Promise<void>;
};

export interface Terminal {
  /** Do the job and return Claude Code's closing message. */
  run(job: Job): Promise<string>;
  /** Forget the finished jobs whose id starts with this. */
  forget(prefix: string): void;
}

export type RexOptions = {
  /** The Rex session the tabs open in. It is created when needed. */
  session?: string;
  /** Where job files live. */
  root?: string;
  /** Where package managers keep downloads, the one place outside its directory a job may write. */
  cache?: string;
  timeoutMs?: number;
  pollMs?: number;
  /** How long Claude Code may take to start before someone is told. */
  startMs?: number;
};

type Started = { windowId: string; at: number };
type Stop = { session_id?: string; last_assistant_message?: string; error?: string; background_tasks?: unknown[] };

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** A hook command that writes its input to a file, whole or not at all. */
const save = (file: string) => [{ hooks: [{ type: "command", command: `cat > ${quote(`${file}.tmp`)} && mv ${quote(`${file}.tmp`)} ${quote(file)}` }] }];

export function rex(opts: RexOptions = {}): Terminal {
  const session = opts.session ?? "arsenale";
  const root = opts.root ?? join(homedir(), ".arsenale", "agents", "jobs");
  const cache = opts.cache ?? join(homedir(), ".arsenale", "agents", "cache");
  const timeoutMs = opts.timeoutMs ?? 45 * 60_000;
  const pollMs = opts.pollMs ?? 1000;
  const startMs = opts.startMs ?? 60_000;

  const sessionExists = async () => (JSON.parse(await sh(["rex", "ls", "--json"])) as { sessions: { label: string }[] }).sessions.some((s) => s.label === session);
  const isOpen = async (windowId: string) =>
    (await sessionExists()) && (JSON.parse(await sh(["rex", "window", "ls", "-s", session, "--json"])) as { windows: { window_id: string }[] }).windows.some((w) => w.window_id === windowId);
  const close = async (windowId: string) => {
    if (await isOpen(windowId)) await sh(["rex", "window", "close", "-s", session, windowId]);
  };

  // One at a time, so two agents starting together don't both create the session.
  let opening: Promise<unknown> = Promise.resolve();
  const open = (job: Job, command: string[]) => {
    const next = opening.then(async () => {
      // --focus=false: don't pull someone away from the tab they are looking at.
      if (await sessionExists()) {
        const out = await sh(["rex", "window", "new", "-s", session, job.label, "--focus=false", "--cwd", job.cwd, "--json", "--", ...command]);
        return (JSON.parse(out) as { window_id: string }).window_id;
      }
      const out = await sh(["rex", "new", session, "--window", job.label, "--cwd", job.cwd, "--json", "--", ...command]);
      return (JSON.parse(out) as { initial_windows: { window_id: string }[] }).initial_windows[0]!.window_id;
    });
    opening = next.catch(() => {});
    return next;
  };

  return {
    async run(job) {
      const dir = join(root, job.id);
      const files = { tab: join(dir, "tab.json"), settings: join(dir, "settings.json"), started: join(dir, "started.json"), stop: join(dir, "stop.json"), failed: join(dir, "failed.json"), attention: join(dir, "attention.json") };
      const read = <T>(file: string) => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : undefined);
      /** Claude Code's answer, once it has stopped and nothing it started still runs. */
      const answer = () => {
        const stop = read<Stop>(files.stop);
        return stop && !stop.background_tasks?.length ? stop : undefined;
      };

      let tab = read<Started>(files.tab);
      if (!tab) {
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const given = Object.keys(job.files ?? {}).map((name) => join(dir, "files", name));
        if (given.length) mkdirSync(join(dir, "files"));
        for (const file of given) writeFileSync(file, job.files![basename(file)]!);
        const settings = {
          ...confine({ ...job, read: given.length ? [join(dir, "files")] : [] }, cache),
          hooks: {
            SessionStart: save(files.started),
            Stop: save(files.stop),
            StopFailure: save(files.failed),
            Notification: save(files.attention).map((h) => ({ matcher: "permission_prompt", ...h })),
          },
        };
        writeFileSync(files.settings, JSON.stringify(settings));
        // No MCP servers: the person's own (mail, calendar, …) are no business of a proposal.
        const command = ["claude", "--strict-mcp-config", "--settings", files.settings, ...(job.tools ? ["--tools", job.tools.join(",")] : []), ...(job.model ? ["--model", job.model] : []), "--", given.length ? `${job.prompt}\n\nYour files:\n${given.map((f) => `- ${f}`).join("\n")}` : job.prompt];
        tab = { windowId: await open(job, command), at: Date.now() };
        writeFileSync(files.tab, JSON.stringify(tab));
      }

      const { windowId, at } = tab;
      let told = false;
      const tell = async (message: string) => {
        if (told) return;
        told = true;
        await job.onAttention?.(`${message} Open the tab "${job.label}" in the Rex session "${session}".`);
      };
      try {
        for (let n = 0; ; n++) {
          const done = answer();
          if (done) {
            const text = done.last_assistant_message?.trim();
            if (!text) throw new Error("Claude Code stopped without an answer");
            await close(windowId).catch(() => {}); // the work is done either way
            return text;
          }
          const failed = read<Stop>(files.failed);
          if (failed) throw new Error(`Claude Code stopped with an error: ${failed.last_assistant_message || failed.error || "unknown"}`);
          if (Date.now() - at > timeoutMs) throw new Error(`Claude Code was not done after ${Math.round(timeoutMs / 60_000)} minutes`);
          if (!existsSync(files.started) && Date.now() - at > startMs) await tell("Claude Code hasn't started. It may be asking whether you trust the folder.");
          if (existsSync(files.attention)) await tell("Claude Code is asking for permission.");
          // Look again after the tab is gone: it may have finished just before.
          if (n % 5 === 4 && !(await isOpen(windowId)) && !answer()) {
            throw new Error(existsSync(files.started) ? "the tab was closed before Claude Code was done" : "Claude Code didn't start. Is it installed, and on Linux, are bubblewrap and socat, which its sandbox needs?");
          }
          await Bun.sleep(pollMs);
        }
      } catch (e) {
        await close(windowId).catch(() => {});
        const id = (read<Stop>(files.failed) ?? read<Stop>(files.started))?.session_id;
        rmSync(dir, { recursive: true, force: true }); // trying again starts over
        const message = e instanceof Error ? e.message : String(e);
        throw new Error(id ? `${message}\n\nTo see what it did: cd ${quote(job.cwd)} && claude --resume ${id}` : message);
      }
    },

    forget(prefix) {
      if (!existsSync(root)) return;
      for (const name of new Bun.Glob(`${prefix}*`).scanSync({ cwd: root, onlyFiles: false })) rmSync(join(root, name), { recursive: true, force: true });
    },
  };
}

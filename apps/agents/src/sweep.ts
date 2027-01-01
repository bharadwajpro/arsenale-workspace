/**
 * The last look at what the builder is about to send to GitHub: no secrets, and nothing personal of
 * whoever runs it. What has been pushed can't be taken back, so this looks at every commit GitHub
 * doesn't have yet, not only at where they end up.
 *
 * It knows secrets by their shape and personal information by what this machine says about its
 * owner. It can't tell whether code is safe: that is for the reviewer.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

type Git = (...args: string[]) => Promise<string>;
type Rule = { what: string; pattern: RegExp };

/** Only shapes that are hardly ever anything else: a false alarm stops the work. */
const SECRETS: Rule[] = [
  { what: "a private key", pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { what: "a GitHub token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{50})/ },
  { what: "an Anthropic key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20}/ },
  { what: "an OpenAI key", pattern: /\bsk-(?:proj-|svcacct-)[A-Za-z0-9_-]{20}|\bsk-[A-Za-z0-9]{48}\b/ },
  { what: "an AWS access key", pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { what: "a Google API key", pattern: /\bAIza[A-Za-z0-9_-]{35}/ },
  { what: "a Slack token", pattern: /\bxox[abeoprs]-[A-Za-z0-9-]{10}/ },
  { what: "a Stripe key", pattern: /\b[rs]k_live_[A-Za-z0-9]{20}/ },
  { what: "an npm token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { what: "an Arsenale token", pattern: /\barsenale_(?:agent|personal)_[A-Za-z0-9_-]{43}/ },
  { what: "a password in a URL", pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp)s?:\/\/[^\s:/@]+:(?![$<{*])[^\s/@]{8,}@(?!localhost\b|127\.0\.0\.1\b)/ },
];

/** Files that hold secrets, whatever is in them. */
const isSecretFile = (path: string) => {
  const name = basename(path);
  return (/^\.env(\..+)?$/.test(name) && !/\.(example|sample|template|dist)$/.test(name)) || /^(id_(rsa|dsa|ecdsa|ed25519)|agent-token|\.netrc)$|\.(p12|pfx)$/.test(name);
};

const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const whole = (s: string) => new RegExp(`(?<![\\p{L}\\p{N}])${literal(s)}(?![\\p{L}\\p{N}])`, "iu");

/** People's own list of what must stay private: ARSENALE_PRIVATE, or else `private.txt` next to the database. One per line. */
export function readPrivate(env: Record<string, string | undefined> = process.env): string[] {
  const file = env.ARSENALE_PRIVATE ?? join(dirname(env.ARSENALE_DB ?? join(homedir(), ".arsenale", "workspace.db")), "private.txt");
  try {
    return readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  } catch (e) {
    if (!env.ARSENALE_PRIVATE && (e as { code?: string }).code === "ENOENT") return [];
    throw new Error(`can't read what must stay private in ${file}: ${e instanceof Error ? e.message : e}`);
  }
}

/** What counts as personal here: the person's list, their home directory, and the emails git knows them by. */
async function personal(git: Git, listed: string[], home: string): Promise<Rule[]> {
  const emails = (await git("config", "--get-all", "user.email").catch(() => "")).split("\n").filter((e) => e.includes("@") && !/noreply|\.invalid$/i.test(e));
  return [
    ...listed.map((term, i) => ({ what: `entry ${i + 1} of your private list`, pattern: whole(term) })),
    ...emails.map((e) => ({ what: "your email address", pattern: whole(e) })),
    // /root is the same everywhere, and says nothing about anyone.
    ...(home === "/root" || home === "/" ? [] : [{ what: "the path of your home directory", pattern: whole(home) }]),
  ];
}

type Line = { where: string; text: string };

/** The lines a `git log -p` adds, and where. */
function added(log: string): Line[] {
  const lines: Line[] = [];
  let file = "";
  let n = 0;
  let left = 0; // added lines still to come in this hunk: what looks like a header inside one is content
  let gone = 0;
  for (const line of log.split("\n")) {
    if (left > 0 || gone > 0) {
      if (line[0] === "+") {
        lines.push({ where: `${file}:${n++}`, text: line.slice(1) });
        left--;
      } else if (line[0] === "-") gone--;
      continue;
    }
    if (line.startsWith("+++ ")) file = line.slice(4).replace(/^"?b\//, "").replace(/["\t]+$/, "");
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      gone = Number(hunk[1] ?? 1);
      n = Number(hunk[2]);
      left = Number(hunk[3] ?? 1);
    }
  }
  return lines;
}

/**
 * Throws if anything that is about to be published should not be: the commits on HEAD that origin
 * doesn't have, and the text that goes with them. The error says where, but never repeats what it found.
 */
export async function sweep(git: Git, texts: Record<string, string>, opts: { private?: string[]; home?: string } = {}) {
  const unpushed = ["HEAD", "--not", "--remotes=origin"];
  // --text and the --no- flags: nothing in the repository gets to decide what is shown here.
  const diff = ["--no-show-signature", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-relative", "--submodule=short", "--diff-merges=first-parent", "--format="];
  const files = (await git("log", ...diff, "--name-only", "--diff-filter=d", "-z", ...unpushed)).split("\0").map((f) => f.trim()).filter(Boolean);
  const lines = [
    ...Object.entries(texts).map(([where, text]) => ({ where, text })),
    { where: "a commit message", text: await git("log", "--no-show-signature", "--no-color", "--format=%B", ...unpushed) },
    ...files.map((f) => ({ where: `the name of ${f}`, text: f })),
    ...added(await git("log", ...diff, "-p", "--text", "--unified=0", "--inter-hunk-context=0", "--src-prefix=a/", "--dst-prefix=b/", ...unpushed)),
  ];
  const rules = [...SECRETS, ...(await personal(git, opts.private ?? readPrivate(), opts.home ?? homedir()))];
  const place = (where: string) => (rules.some((r) => r.pattern.test(where)) ? "a file whose name is private" : where);
  const found = new Set(files.filter(isSecretFile).map((f) => `${place(f)}: a file that holds secrets`));
  for (const { where, text } of lines) for (const r of rules) if (r.pattern.test(text)) found.add(`${place(where)}: ${r.what}`);
  if (!found.size) return;
  const all = [...found];
  const more = all.length > 20 ? `\n- and ${all.length - 20} more` : "";
  throw new Error(`nothing was sent to GitHub, because it has something private in it:\n\n${all.slice(0, 20).map((f) => `- ${f}`).join("\n")}${more}`);
}

/** Claude Code names files by their full path. People reading the pull request only need the part inside the project. */
export const withoutPaths = (text: string, dir: string, home = homedir()) => {
  const inside = text.replaceAll(`${dir}/`, "");
  return home === "/" ? inside : inside.replace(new RegExp(whole(home), "giu"), "~");
};

/**
 * The researcher: answers `research` proposals with a written report, using Claude Code in a Rex tab
 * with web search and web fetch. When the proposal names a project it works in that project's
 * directory and can read the code there, but it can't change anything or run commands.
 */
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Artifact, Proposal } from "@arsenale/spec";
import type { ArtifactInput } from "./arsenale";
import { projectOf, readProjects, type Project } from "./projects";
import type { Tell, Worker } from "./runner";
import type { Terminal } from "./terminal";

const TASK = `You are a research agent in a software team's workspace. People send you questions as proposals; you answer each with a report a busy person can act on.

Research the question properly: search the web, read primary sources (official docs, specs, source code, papers) and check claims against more than one source when it matters. Say plainly when something is uncertain or contested. Nobody may be watching, so decide for yourself rather than asking.

Your last message is the report, in markdown, complete in that one message:
- First line: a level-1 heading with a specific title for the report.
- Second paragraph: one to three sentences beginning "Summary:" that answer the question directly.
- Then the findings, organized under level-2 headings, as long as the question needs and no longer.
- End with "## Recommendation" when the question calls for a decision.
Cite sources inline as markdown links. That message holds only the report: no preamble, no notes about your process.`;

export type ResearcherOptions = {
  terminal: Terminal;
  projects?: () => Project[];
  /** Model for Claude Code; unset uses Claude Code's default. */
  model?: string;
  /** Where it works when a question isn't about a project. */
  workdir?: string;
};

export function researcher(opts: ResearcherOptions): Worker {
  const projects = opts.projects ?? readProjects;

  const run = (p: Proposal, revision: number, prompt: string, tell: Tell) => {
    const project = projectOf(p, projects());
    if (project && !existsSync(project.directory)) throw new Error(`the directory of ${project.name} doesn't exist on this machine: ${project.directory}`);
    const cwd = project?.directory ?? opts.workdir ?? join(homedir(), ".arsenale", "agents", "researcher");
    if (!project) mkdirSync(cwd, { recursive: true });
    return opts.terminal.run({
      id: `${p.id}-r${revision}`,
      label: `Researcher: ${p.title.slice(0, 60)}${revision > 1 ? ` (revision ${revision})` : ""}`,
      cwd,
      prompt: `${TASK}\n\n${project ? `The question is about the project in the current directory, which you can read.\n\n` : ""}${prompt}`,
      allow: ["WebSearch", "WebFetch"],
      deny: ["Bash", "Edit", "Write", "NotebookEdit"],
      model: opts.model,
      onAttention: tell,
    });
  };

  const ask = (p: Proposal) => `# ${p.title}\n\n${p.body.trim() || "(No further details were given.)"}${p.systems.length ? `\n\nThis concerns: ${p.systems.join(", ")}` : ""}`;

  return {
    id: "researcher",
    name: "Researcher",
    description: "Answers research proposals with a sourced report (Claude Code with web search, in a Rex tab).",
    handles: ["research"],
    work: async (p, tell) => toArtifact(p, await run(p, 1, ask(p), tell)),
    async revise(p: Proposal, rejected: Artifact, feedback: string[], tell) {
      const previous = rejected.content.format === "markdown" || rejected.content.format === "text" ? rejected.content.body : "";
      const prompt = `${ask(p)}\n\n---\n\nYou already wrote a report on this, and the reviewer asked for changes.\n\nYour previous report:\n\n<previous_report>\n# ${rejected.title}\n\n${rejected.summary ? `Summary: ${rejected.summary}\n\n` : ""}${previous}\n</previous_report>\n\nWhat the reviewer asked for:\n\n${feedback.map((f) => `- ${f}`).join("\n") || "- (no comment given)"}\n\nWrite the complete revised report, in the same format.`;
      return toArtifact(p, await run(p, rejected.revision + 1, prompt, tell));
    },
    finish: async (p) => {
      opts.terminal.forget(`${p.id}-`);
      return undefined;
    },
  };
}

/** Split the report into the artifact's title, summary and body. */
export function toArtifact(p: Proposal, report: string): ArtifactInput {
  let body = report;
  let title = p.title;
  const h1 = /^#\s+(.+)\n+/.exec(body);
  if (h1) {
    title = h1[1]!.trim();
    body = body.slice(h1[0].length);
  }
  let summary: string | undefined;
  const sum = /^\**Summary:?\**:?\s*(.+?)\n\n/s.exec(body);
  if (sum) {
    summary = sum[1]!.trim();
    body = body.slice(sum[0].length);
  }
  return { kind: "report", title: title.slice(0, 300), summary: summary?.slice(0, 5000), content: { format: "markdown", body }, risk: "low" };
}

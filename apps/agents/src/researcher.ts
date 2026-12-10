/**
 * The researcher: answers `research` proposals with a written report, using Claude on the
 * Anthropic API with web search and web fetch.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { Artifact, Proposal } from "@arsenale/spec";
import type { ArtifactInput } from "./arsenale";
import type { Worker } from "./runner";

const SYSTEM = `You are a research agent in a software team's workspace. People send you questions as proposals; you answer each with a report a busy person can act on.

Research the question properly: search the web, read primary sources (official docs, specs, source code, papers) and check claims against more than one source when it matters. Say plainly when something is uncertain or contested.

Write the report in markdown:
- First line: a level-1 heading with a specific title for the report.
- Second paragraph: one to three sentences beginning "Summary:" that answer the question directly.
- Then the findings, organized under level-2 headings, as long as the question needs and no longer.
- End with "## Recommendation" when the question calls for a decision.
Cite sources inline as markdown links. Write only the report: no preamble, no notes about your process.`;

type Source = { url: string; title: string };

export function researcher(opts: { model?: string } = {}): Worker {
  const client = new Anthropic();
  const model = opts.model ?? "claude-opus-5-5";

  async function run(prompt: string): Promise<{ text: string; sources: Source[] }> {
    const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: prompt }];
    const texts: string[] = [];
    const sources = new Map<string, Source>();
    let container: string | undefined;

    // A server-tool turn can pause; send it back unchanged and the server resumes it.
    for (let resumes = 0; ; resumes++) {
      const res = await client.beta.messages
        .stream({
          model,
          max_tokens: 64000,
          system: SYSTEM,
          messages,
          tools: [
            { type: "web_search_20260318", name: "web_search", max_uses: 12 },
            { type: "web_fetch_20260318", name: "web_fetch", max_uses: 12 },
          ],
          thinking: { type: "adaptive" },
          output_config: { effort: "high" },
          ...(container ? { container } : {}),
          // If a safety classifier declines, the API re-runs the request on a fallback model.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
        })
        .finalMessage();
      if (res.container?.id) container = res.container.id;

      for (const block of res.content) {
        if (block.type !== "text") continue;
        texts.push(block.text);
        for (const c of block.citations ?? []) {
          if ("url" in c && typeof c.url === "string") sources.set(c.url, { url: c.url, title: ("title" in c && typeof c.title === "string" && c.title) || c.url });
        }
      }

      if (res.stop_reason === "pause_turn") {
        if (resumes >= 8) throw new Error("the research turn was still paused after 8 resumes");
        messages.push({ role: "assistant", content: res.content });
        continue;
      }
      if (res.stop_reason === "refusal") throw new Error(`the model declined: ${res.stop_details?.explanation ?? "refusal"}`);
      if (res.stop_reason === "max_tokens") throw new Error("the report was cut off (max_tokens)");
      break;
    }
    const text = texts.join("").trim();
    if (!text) throw new Error("the model returned no report");
    return { text, sources: [...sources.values()] };
  }

  /** Split the report into the artifact's title, summary and body. */
  function toArtifact(p: Proposal, report: { text: string; sources: Source[] }): ArtifactInput {
    let body = report.text;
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
    const linked = new Set([...body.matchAll(/\]\((https?:[^)\s]+)\)/g)].map((m) => m[1]));
    const extra = report.sources.filter((s) => !linked.has(s.url));
    if (extra.length) body += `\n\n## Sources\n\n${extra.map((s) => `- [${s.title.replace(/[[\]]/g, "")}](${s.url})`).join("\n")}\n`;
    return {
      kind: "report",
      title: title.slice(0, 300),
      summary: summary?.slice(0, 5000),
      content: { format: "markdown", body },
      risk: "low",
      metadata: { model, sources: report.sources.length },
    };
  }

  const ask = (p: Proposal) => `# ${p.title}\n\n${p.body.trim() || "(No further details were given.)"}${p.systems.length ? `\n\nThis concerns: ${p.systems.join(", ")}` : ""}`;

  return {
    id: "researcher",
    name: "Researcher",
    description: "Answers research proposals with a sourced report (Claude on the Anthropic API, with web search).",
    handles: ["research"],
    async work(p) {
      return toArtifact(p, await run(ask(p)));
    },
    async revise(p: Proposal, rejected: Artifact, feedback: string[]) {
      const previous = rejected.content.format === "markdown" || rejected.content.format === "text" ? rejected.content.body : "";
      const prompt = `${ask(p)}\n\n---\n\nYou already wrote a report on this, and the reviewer asked for changes.\n\nYour previous report:\n\n<previous_report>\n# ${rejected.title}\n\n${rejected.summary ? `Summary: ${rejected.summary}\n\n` : ""}${previous}\n</previous_report>\n\nWhat the reviewer asked for:\n\n${feedback.map((f) => `- ${f}`).join("\n") || "- (no comment given)"}\n\nWrite the complete revised report, in the same format.`;
      return toArtifact(p, await run(prompt));
    },
  };
}

import DOMPurify from "dompurify";
import { marked } from "marked";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Actor, Agent, Artifact, Event, Person, Persona, Proposal, QueueItem, Review } from "@arsenale/spec";
import { api, ApiError, getActing, refresh, setActing, useData, useTick } from "./api";

// Links in agent-written markdown open in a new tab, without access to this page.
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

// ── Types the API returns ──────────────────────────────────────────────────

type Workspace = { people: Person[]; personas: Persona[]; agents: Agent[]; models: string[] };
type ProposalRow = Proposal & { artifactCounts: { total: number; inReview: number } };
type ArtifactRow = Artifact & { proposalTitle: string };
type QueueEntry = QueueItem & { artifact: Artifact; proposal: { id: string; kind: string; title: string } };

// ── Routing (hash based, so the server only serves one page) ────────────────

function useRoute() {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = () => setHash(location.hash);
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return hash.replace(/^#/, "") || "/";
}
const go = (path: string) => (location.hash = path);

// ── Formatting ─────────────────────────────────────────────────────────────

function ago(iso: string) {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  const fut = s < 0;
  const a = Math.abs(s);
  const v = a < 60 ? "just now" : a < 3600 ? `${Math.round(a / 60)}m` : a < 86400 ? `${Math.round(a / 3600)}h` : `${Math.round(a / 86400)}d`;
  if (v === "just now") return v;
  return fut ? `in ${v}` : `${v} ago`;
}
const fullDate = (iso: string) => new Date(iso).toLocaleString();

const KIND_LABEL: Record<string, string> = { research: "Research", improvement: "Improvement", new_project: "New project" };
const kindLabel = (k: string) => KIND_LABEL[k] ?? k.replace(/[_-]/g, " ").replace(/^./, (c) => c.toUpperCase());

const STATUS_LABEL: Record<string, string> = {
  draft: "Draft",
  open: "Open",
  in_progress: "In progress",
  completed: "Completed",
  withdrawn: "Withdrawn",
  in_review: "In review",
  approved: "Approved",
  rejected: "Rejected",
  superseded: "Superseded",
};

function useNames(ws?: Workspace) {
  return useMemo(() => {
    const people = new Map(ws?.people.map((p) => [p.id, p.name]));
    const agents = new Map(ws?.agents.map((a) => [a.id, a.name]));
    const personas = new Map(ws?.personas.map((p) => [p.id, p.name]));
    const actor = (a?: Actor) => {
      if (!a) return "—";
      if (a.type === "system") return "Arsenale";
      if (a.type === "agent") return agents.get(a.id) ?? a.id;
      if (a.type === "delegate") return `${people.get(a.personId) ?? a.personId}'s delegate`;
      return people.get(a.id) ?? a.id;
    };
    const group = (key: string) => {
      const [type, id] = key.split(":");
      if (type === "proposer") return "The proposer";
      if (type === "persona") return personas.get(id!) ?? id!;
      if (type === "agent") return agents.get(id!) ?? id!;
      if (type === "escalation") return `Escalated to ${personas.get(id!) ?? id}`;
      return key;
    };
    return { people, agents, personas, actor, group };
  }, [ws]);
}

// ── Small components ───────────────────────────────────────────────────────

function Markdown({ text }: { text: string }) {
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true }) as string), [text]);
  return <div className="prose" dangerouslySetInnerHTML={{ __html: html }} />;
}

function Badge({ status }: { status: string }) {
  return <span className={`badge badge-${status}`}>{STATUS_LABEL[status] ?? status}</span>;
}

function Chip({ children, tone }: { children: ReactNode; tone?: string }) {
  return <span className={`chip ${tone ? `chip-${tone}` : ""}`}>{children}</span>;
}

function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {children && <p className="muted">{children}</p>}
    </div>
  );
}

function Loading({ error }: { error?: Error }) {
  if (error) return <div className="error">{error.message}</div>;
  return <div className="muted pad">Loading…</div>;
}

function Tabs<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="tabs" role="tablist">
      {options.map(([v, label]) => (
        <button key={v} role="tab" aria-selected={v === value} className={v === value ? "tab active" : "tab"} onClick={() => onChange(v)}>
          {label}
        </button>
      ))}
    </div>
  );
}

function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
      refresh();
      return true;
    } catch (e) {
      setError(e instanceof ApiError || e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

function Activity({ events: all, names }: { events: Event[]; names: ReturnType<typeof useNames> }) {
  // A person's review that decides the artifact is logged twice (the review, then the outcome): show it once.
  const events = all.filter((e, i) => {
    if (e.type !== "artifact.approved" && e.type !== "artifact.rejected") return true;
    const prev = all[i - 1];
    return !(prev?.type === "review.recorded" && JSON.stringify(prev.actor) === JSON.stringify(e.actor));
  });
  if (!events.length) return null;
  return (
    <section className="card">
      <h3>Activity</h3>
      <ol className="timeline">
        {events.map((e) => (
          <li key={e.seq}>
            <span className="tl-who">{names.actor(e.actor)}</span> <span className="tl-what">{describeEvent(e)}</span>{" "}
            <time className="muted" title={fullDate(e.at)}>
              {ago(e.at)}
            </time>
          </li>
        ))}
      </ol>
    </section>
  );
}

function describeEvent(e: Event) {
  const d = e.data as Record<string, unknown>;
  const map: Record<string, string> = {
    "proposal.created": "proposed this",
    "proposal.submitted": "opened it to agents",
    "proposal.in_progress": "picked it up",
    "proposal.completed": "marked it complete",
    "proposal.withdrawn": "withdrew it",
    "proposal.updated": "edited it",
    "proposal.prioritized": `set its priority to ${String(d.level ?? "").toUpperCase()}`,
    "artifact.submitted": "submitted an artifact",
    "artifact.approved": "approved the artifact",
    "artifact.rejected": "rejected the artifact",
    "artifact.withdrawn": "withdrew the artifact",
    "artifact.superseded": "replaced it with a new revision",
    "artifact.escalated": "escalated the review",
    "review.recorded": d.verdict === "approve" ? "approved" : "requested changes",
    "review.overdue": "flagged the review as overdue",
    "review.unroutable": "found no one to review it",
    "delegate.approve": "approved",
    "delegate.reject": "requested changes",
    "delegate.defer": "left it for a person",
  };
  if (e.type === "artifact.approved" || e.type === "artifact.rejected") {
    const via = String(d.via ?? "");
    if (via === "policy") return "approved it by policy: no review needed";
    if (via === "timeout") return `${e.type.endsWith("approved") ? "approved" : "rejected"} it when the deadline passed`;
  }
  return map[e.type] ?? e.type.replace(/[._]/g, " ");
}

// ── Layout ─────────────────────────────────────────────────────────────────

function App() {
  const route = useRoute();
  const ws = useData<Workspace>("/api/workspace");
  const tick = useTick();
  const acting = getActing();
  const me = ws.data?.people.find((p) => p.id === acting);
  const queue = useData<{ items: QueueEntry[] }>(me ? "/api/queue" : null);
  const names = useNames(ws.data);

  // Pick someone to act as on first visit.
  useEffect(() => {
    if (!ws.data) return;
    if (!ws.data.people.length) {
      if (route !== "/people/new") go("/people/new");
    } else if (!me) setActing(ws.data.people[0]!.id);
  }, [ws.data, me, route, tick]);

  if (!ws.data) return <Loading error={ws.error} />;

  const waiting = queue.data?.items.filter((i) => i.state === "awaiting_human" || i.state === "delegate_pending").length ?? 0;
  const nav: [string, string, ReactNode?][] = [
    ["/", "Waiting on you", waiting ? <span className="count">{waiting}</span> : null],
    ["/proposals", "Proposals"],
    ["/artifacts", "Artifacts"],
  ];
  const active = (p: string) => (p === "/" ? route === "/" : route.startsWith(p) && route !== "/proposals/new");

  let page: ReactNode;
  let m: RegExpExecArray | null;
  if (route === "/people/new") page = <NewPerson ws={ws.data} />;
  else if (!me) page = <Loading />;
  else if (route === "/") page = <QueuePage names={names} />;
  else if (route === "/proposals/new") page = <NewProposal />;
  else if (route === "/proposals") page = <ProposalsPage names={names} me={me} />;
  else if ((m = /^\/proposals\/([^/]+)$/.exec(route))) page = <ProposalPage id={m[1]!} names={names} me={me} />;
  else if (route === "/artifacts") page = <ArtifactsPage names={names} />;
  else if ((m = /^\/artifacts\/([^/]+)$/.exec(route))) page = <ArtifactPage id={m[1]!} names={names} me={me} />;
  else page = <Empty title="Page not found" />;

  return (
    <div className="shell">
      <aside className="sidebar">
        <a className="brand" href="#/">
          <span className="brand-mark">A</span>
          <span>
            Arsenale
            <small>Workspace</small>
          </span>
        </a>
        <a className="btn btn-primary btn-block" href="#/proposals/new">
          New proposal
        </a>
        <nav>
          {nav.map(([p, label, extra]) => (
            <a key={p} href={`#${p}`} className={active(p) ? "nav-item active" : "nav-item"}>
              {label}
              {extra}
            </a>
          ))}
        </nav>
        <div className="sidebar-foot">
          {ws.data.people.length > 0 && (
            <label className="acting">
              <span className="muted">Acting as</span>
              <select value={acting ?? ""} onChange={(e) => setActing(e.target.value)}>
                {ws.data.people.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {me && <div className="muted small">{me.roles.map((r) => names.personas.get(r.personaId) ?? r.personaId).join(" · ")}</div>}
          <a className="small" href="#/people/new">
            Add a person
          </a>
          <div className="muted small">
            {ws.data.agents.length ? `${ws.data.agents.length} agent${ws.data.agents.length > 1 ? "s" : ""} connected` : "No agents yet"}
          </div>
        </div>
      </aside>
      <main className="main">{page}</main>
    </div>
  );
}

// ── Waiting on you ─────────────────────────────────────────────────────────

function QueuePage({ names }: { names: ReturnType<typeof useNames> }) {
  const [include, setInclude] = useState<"open" | "all">("open");
  const q = useData<{ orderedBy: string; items: QueueEntry[] }>(`/api/queue?include=${include}`);
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Waiting on you</h1>
          <p className="muted">
            Artifacts that need your decision.{" "}
            {q.data?.orderedBy === "delegate" ? "Ordered by your prioritization delegate." : "Soonest deadline first."}
          </p>
        </div>
        <Tabs
          value={include}
          onChange={setInclude}
          options={[
            ["open", "Open"],
            ["all", "History"],
          ]}
        />
      </header>
      {!q.data ? (
        <Loading error={q.error} />
      ) : !q.data.items.length ? (
        <Empty title={include === "open" ? "Nothing needs you right now" : "No history yet"}>
          When agents submit work that policy routes to you, it shows up here.
        </Empty>
      ) : (
        <ul className="list">
          {q.data.items.map((i) => (
            <li key={i.id}>
              <a className="row" href={`#/artifacts/${i.artifactId}`}>
                <div className="row-main">
                  <div className="row-title">{i.artifact.title}</div>
                  <div className="row-sub muted">
                    {kindLabel(i.artifact.kind)} for <em>{i.proposal.title}</em> · by {names.actor(i.artifact.producedBy)}
                  </div>
                  {i.priority && <div className="row-note">{i.priority.reason}</div>}
                  {i.deferredBecause && <div className="row-note">Your delegate left this for you: {i.deferredBecause}</div>}
                </div>
                <div className="row-side">
                  {i.priority && <Chip tone={i.priority.level}>{i.priority.level.toUpperCase()}</Chip>}
                  <Chip tone={`risk-${i.artifact.risk}`}>{i.artifact.risk} risk</Chip>
                  {i.state === "delegate_pending" ? (
                    <Chip tone="delegate">With your delegate</Chip>
                  ) : i.state === "awaiting_human" ? (
                    <span className="muted small" title={fullDate(i.dueAt)}>
                      due {ago(i.dueAt)}
                    </span>
                  ) : (
                    <Badge status={i.artifact.status} />
                  )}
                </div>
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── Proposals ──────────────────────────────────────────────────────────────

function ProposalsPage({ names, me }: { names: ReturnType<typeof useNames>; me: Person }) {
  const [tab, setTab] = useState<"active" | "mine" | "completed" | "all">("active");
  const list = useData<ProposalRow[]>(tab === "mine" ? `/api/proposals?proposedBy=${me.id}` : tab === "completed" ? "/api/proposals?status=completed" : "/api/proposals");
  const rows = (list.data ?? []).filter((p) => (tab === "active" ? ["draft", "open", "in_progress"].includes(p.status) : true));
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Proposals</h1>
          <p className="muted">Work people and agents have asked for.</p>
        </div>
        <Tabs
          value={tab}
          onChange={setTab}
          options={[
            ["active", "Active"],
            ["mine", "Mine"],
            ["completed", "Completed"],
            ["all", "All"],
          ]}
        />
      </header>
      {!list.data ? (
        <Loading error={list.error} />
      ) : !rows.length ? (
        <Empty title="No proposals here">
          <a href="#/proposals/new">Propose something</a>: research a question, improve a system, or start a new project.
        </Empty>
      ) : (
        <ul className="list">
          {rows.map((p) => (
            <li key={p.id}>
              <a className="row" href={`#/proposals/${p.id}`}>
                <div className="row-main">
                  <div className="row-title">{p.title}</div>
                  <div className="row-sub muted">
                    {kindLabel(p.kind)} · {names.actor(p.proposedBy)} · {ago(p.createdAt)}
                    {p.claimedBy && <> · {names.agents.get(p.claimedBy) ?? p.claimedBy} is on it</>}
                    {p.systems.length > 0 && <> · {p.systems.join(", ")}</>}
                  </div>
                </div>
                <div className="row-side">
                  {p.artifactCounts.inReview > 0 && <Chip tone="review">{p.artifactCounts.inReview} in review</Chip>}
                  {p.artifactCounts.total > 0 && !p.artifactCounts.inReview && (
                    <span className="muted small">
                      {p.artifactCounts.total} artifact{p.artifactCounts.total > 1 ? "s" : ""}
                    </span>
                  )}
                  <Badge status={p.status} />
                </div>
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const KIND_HELP: Record<string, string> = {
  research: "A question to look into. The answer comes back to you as a report.",
  improvement: "A change to an existing codebase. The result comes back as a pull request to review.",
  new_project: "Something new to build. The result comes back as a pull request to review.",
};

function NewProposal() {
  const [kind, setKind] = useState("research");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [repo, setRepo] = useState("");
  const { busy, error, run } = useAction();
  const needsRepo = kind !== "research";

  const submit = async (open: boolean) => {
    let id = "";
    const ok = await run(async () => {
      const p = await api<Proposal>("POST", "/api/proposals", {
        kind,
        title: title.trim(),
        body,
        systems: repo.trim() ? [repo.trim()] : [],
        submit: open,
      });
      id = p.id;
    });
    if (ok) go(`/proposals/${id}`);
  };

  return (
    <div className="page narrow">
      <header className="page-head">
        <div>
          <h1>New proposal</h1>
          <p className="muted">Say what you want done. An agent picks it up and brings back something for you to decide on.</p>
        </div>
      </header>
      <form
        className="card form"
        onSubmit={(e) => {
          e.preventDefault();
          submit(true);
        }}
      >
        <fieldset className="kinds">
          <legend>Kind</legend>
          {Object.keys(KIND_HELP).map((k) => (
            <label key={k} className={kind === k ? "kind active" : "kind"}>
              <input type="radio" name="kind" value={k} checked={kind === k} onChange={() => setKind(k)} />
              <strong>{kindLabel(k)}</strong>
              <span className="muted small">{KIND_HELP[k]}</span>
            </label>
          ))}
        </fieldset>
        <label>
          Title
          <input required maxLength={300} value={title} onChange={(e) => setTitle(e.target.value)} placeholder={kind === "research" ? "Can you research what…" : "Add…"} />
        </label>
        <label>
          Details <span className="muted small">Markdown</span>
          <textarea rows={8} value={body} onChange={(e) => setBody(e.target.value)} placeholder="Context, constraints, what a good result looks like." />
        </label>
        <label>
          GitHub repository {needsRepo ? "" : <span className="muted small">optional</span>}
          <input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="owner/name" pattern="[\w.-]+/[\w.-]+" required={needsRepo} />
          <span className="muted small">
            {kind === "new_project" ? "Where the new project should live. The agent creates it if it doesn't exist yet and it's allowed to." : "The codebase this is about."}
          </span>
        </label>
        {error && <div className="error">{error}</div>}
        <div className="actions">
          <button type="button" className="btn" disabled={busy || !title.trim()} onClick={() => submit(false)}>
            Save draft
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy || !title.trim()}>
            Propose
          </button>
        </div>
      </form>
    </div>
  );
}

function ProposalPage({ id, names, me }: { id: string; names: ReturnType<typeof useNames>; me: Person }) {
  const d = useData<{ proposal: Proposal; artifacts: Artifact[]; activity: Event[] }>(`/api/proposals/${id}`);
  const { busy, error, run } = useAction();
  if (!d.data) return <Loading error={d.error} />;
  const { proposal: p, artifacts, activity } = d.data;
  const mine = p.proposedBy.type === "person" && p.proposedBy.id === me.id;
  const closed = p.status === "completed" || p.status === "withdrawn";
  const shown = artifacts.filter((a) => a.status !== "superseded");

  return (
    <div className="page">
      <a className="back" href="#/proposals">
        ← Proposals
      </a>
      <header className="page-head">
        <div>
          <div className="eyebrow">
            {kindLabel(p.kind)} · <Badge status={p.status} />
          </div>
          <h1>{p.title}</h1>
        </div>
        {mine && !closed && (
          <div className="actions">
            {p.status === "draft" && (
              <button className="btn btn-primary" disabled={busy} onClick={() => run(() => api("POST", `/api/proposals/${id}/submit`))}>
                Open to agents
              </button>
            )}
            {p.status === "in_progress" && (
              <button className="btn" disabled={busy} onClick={() => run(() => api("POST", `/api/proposals/${id}/complete`, {}))}>
                Mark complete
              </button>
            )}
            <button
              className="btn btn-danger"
              disabled={busy}
              onClick={() => confirm("Withdraw this proposal? Artifacts still in review are withdrawn too.") && run(() => api("POST", `/api/proposals/${id}/withdraw`, {}))}
            >
              Withdraw
            </button>
          </div>
        )}
      </header>
      {error && <div className="error">{error}</div>}
      <div className="split">
        <div className="col">
          <section className="card">{p.body.trim() ? <Markdown text={p.body} /> : <p className="muted">No details given.</p>}</section>
          <section className="card">
            <h3>Artifacts</h3>
            {!shown.length ? (
              <p className="muted">{p.status === "open" ? "Waiting for an agent to pick this up." : p.status === "draft" ? "Open the proposal to agents to get started." : "Nothing submitted yet."}</p>
            ) : (
              <ul className="list flush">
                {shown.map((a) => (
                  <li key={a.id}>
                    <a className="row" href={`#/artifacts/${a.id}`}>
                      <div className="row-main">
                        <div className="row-title">{a.title}</div>
                        <div className="row-sub muted">
                          {kindLabel(a.kind)}
                          {a.revision > 1 && ` · revision ${a.revision}`} · {names.actor(a.producedBy)} · {ago(a.createdAt)}
                        </div>
                      </div>
                      <div className="row-side">
                        <Badge status={a.status} />
                      </div>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <Activity events={activity} names={names} />
        </div>
        <aside className="col side">
          <section className="card meta">
            <dl>
              <dt>Proposed by</dt>
              <dd>{names.actor(p.proposedBy)}</dd>
              <dt>Created</dt>
              <dd title={fullDate(p.createdAt)}>{ago(p.createdAt)}</dd>
              <dt>Agent</dt>
              <dd>{p.claimedBy ? (names.agents.get(p.claimedBy) ?? p.claimedBy) : <span className="muted">Not picked up yet</span>}</dd>
              {p.systems.length > 0 && (
                <>
                  <dt>Repository</dt>
                  <dd>
                    {p.systems.map((s) => (
                      <div key={s}>
                        {/^[\w.-]+\/[\w.-]+$/.test(s) ? (
                          <a href={`https://github.com/${s}`} target="_blank" rel="noreferrer">
                            {s}
                          </a>
                        ) : (
                          s
                        )}
                      </div>
                    ))}
                  </dd>
                </>
              )}
              {p.priority && (
                <>
                  <dt>Priority</dt>
                  <dd>
                    {p.priority.level.toUpperCase()} <span className="muted small">{p.priority.reason}</span>
                  </dd>
                </>
              )}
              {p.closedReason && (
                <>
                  <dt>Closed</dt>
                  <dd>{p.closedReason}</dd>
                </>
              )}
            </dl>
          </section>
        </aside>
      </div>
    </div>
  );
}

// ── Artifacts ──────────────────────────────────────────────────────────────

function ArtifactsPage({ names }: { names: ReturnType<typeof useNames> }) {
  const [tab, setTab] = useState<"in_review" | "approved" | "rejected" | "all">("in_review");
  const list = useData<ArtifactRow[]>(tab === "all" ? "/api/artifacts" : `/api/artifacts?status=${tab}`);
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Artifacts</h1>
          <p className="muted">Everything agents have produced, and how it was decided.</p>
        </div>
        <Tabs
          value={tab}
          onChange={setTab}
          options={[
            ["in_review", "In review"],
            ["approved", "Approved"],
            ["rejected", "Rejected"],
            ["all", "All"],
          ]}
        />
      </header>
      {!list.data ? (
        <Loading error={list.error} />
      ) : !list.data.length ? (
        <Empty title="No artifacts here" />
      ) : (
        <ul className="list">
          {list.data.map((a) => (
            <li key={a.id}>
              <a className="row" href={`#/artifacts/${a.id}`}>
                <div className="row-main">
                  <div className="row-title">{a.title}</div>
                  <div className="row-sub muted">
                    {kindLabel(a.kind)} for <em>{a.proposalTitle}</em> · {names.actor(a.producedBy)} · {ago(a.createdAt)}
                  </div>
                </div>
                <div className="row-side">
                  {a.resolution && <span className="muted small">via {resolutionVia(a.resolution.via)}</span>}
                  <Badge status={a.status} />
                </div>
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const resolutionVia = (via: string) => ({ policy: "policy", delegate: "a delegate", human: "a person", agent: "an agent", timeout: "deadline" })[via] ?? via;

function ArtifactContent({ a }: { a: Artifact }) {
  const c = a.content;
  if (c.format === "markdown") return <Markdown text={c.body} />;
  if (c.format === "text") return <pre className="text">{c.body}</pre>;
  if (c.format === "json") return <pre className="text">{JSON.stringify(c.body, null, 2)}</pre>;
  const pr = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(c.url);
  return (
    <a className="linkcard" href={c.url} target="_blank" rel="noreferrer">
      <span className="linkcard-label">{pr ? `Pull request #${pr[2]} · ${pr[1]}` : "Open link"}</span>
      <span className="muted small">{c.url}</span>
    </a>
  );
}

function ArtifactPage({ id, names, me }: { id: string; names: ReturnType<typeof useNames>; me: Person }) {
  const d = useData<{ artifact: Artifact; proposal: Proposal; reviews: Review[]; revisions: Artifact[]; activity: Event[] }>(`/api/artifacts/${id}`);
  const [comment, setComment] = useState("");
  const { busy, error, run } = useAction();
  useEffect(() => setComment(""), [id]);
  if (!d.data) return <Loading error={d.error} />;
  const { artifact: a, proposal: p, reviews, revisions } = d.data;
  const r = a.review;
  const myReviews = reviews.filter((v) => (v.actor.type === "person" && v.actor.id === me.id) || (v.actor.type === "delegate" && v.actor.personId === me.id));

  const review = (verdict: "approve" | "reject") => run(() => api("POST", `/api/artifacts/${id}/review`, { verdict, comment: comment.trim() || undefined })).then((ok) => ok && setComment(""));

  return (
    <div className="page">
      <a className="back" href={`#/proposals/${p.id}`}>
        ← {p.title}
      </a>
      <header className="page-head">
        <div>
          <div className="eyebrow">
            {kindLabel(a.kind)}
            {a.revision > 1 && ` · revision ${a.revision}`} · <Badge status={a.status} />
          </div>
          <h1>{a.title}</h1>
          <p className="muted">
            By {names.actor(a.producedBy)} · {ago(a.createdAt)}
          </p>
        </div>
      </header>

      {a.resolution && (
        <div className={`banner banner-${a.resolution.verdict}`}>
          <strong>{a.resolution.verdict === "approved" ? "Approved" : "Changes requested"}</strong> by {a.resolution.by ? names.actor(a.resolution.by) : resolutionVia(a.resolution.via)}{" "}
          <span className="muted">· {ago(a.resolution.at)}</span>
          {a.resolution.comment && <div className="banner-body">{a.resolution.comment}</div>}
        </div>
      )}

      <div className="split">
        <div className="col">
          {(a.summary || a.recommendation) && (
            <section className="card">
              {a.summary && (
                <div className="lede">
                  <Markdown text={a.summary} />
                </div>
              )}
              {a.recommendation && (
                <p>
                  <span className="label">Agent's recommendation</span> {a.recommendation}
                </p>
              )}
            </section>
          )}
          <section className="card">
            <ArtifactContent a={a} />
            {a.attachments.length > 0 && (
              <ul className="attachments">
                {a.attachments.map((t) => (
                  <li key={t.url}>
                    <a href={t.url} target="_blank" rel="noreferrer">
                      {t.name}
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {a.status === "in_review" && (
            <section className="card review-box">
              <h3>Your decision</h3>
              {myReviews.length > 0 && <p className="muted small">You (or your delegate) already reviewed this. A new verdict replaces the earlier one.</p>}
              <textarea rows={3} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Comment. Required to request changes: tell the agent what to change." />
              {error && <div className="error">{error}</div>}
              <div className="actions">
                <button className="btn btn-danger" disabled={busy || !comment.trim()} onClick={() => review("reject")} title={comment.trim() ? "" : "Add a comment saying what to change"}>
                  Request changes
                </button>
                <button className="btn btn-primary" disabled={busy} onClick={() => review("approve")}>
                  Approve
                </button>
              </div>
            </section>
          )}

          {reviews.length > 0 && (
            <section className="card">
              <h3>Reviews</h3>
              <ul className="reviews">
                {reviews.map((v) => (
                  <li key={v.id}>
                    <div>
                      <strong>{names.actor(v.actor)}</strong> <span className={v.verdict === "approve" ? "ok" : "bad"}>{v.verdict === "approve" ? "approved" : "requested changes"}</span>{" "}
                      <span className="muted small">
                        as {names.group(v.group)} · {ago(v.at)}
                        {v.confidence !== undefined && ` · confidence ${Math.round(v.confidence * 100)}%`}
                      </span>
                    </div>
                    {v.comment && <p className="review-comment">{v.comment}</p>}
                  </li>
                ))}
              </ul>
            </section>
          )}
          <Activity events={d.data.activity} names={names} />
        </div>

        <aside className="col side">
          <section className="card meta">
            <h3>How it's decided</h3>
            <dl>
              <dt>Policy</dt>
              <dd>{r.policyId}</dd>
              {r.required ? (
                <>
                  <dt>Reviewers</dt>
                  <dd>
                    {r.reviewers.map((g, i) => (
                      <div key={i}>{names.group(g.type === "proposer" ? "proposer" : `${g.type}:${g.id}`)}</div>
                    ))}
                    {r.escalatedTo.map((e) => (
                      <div key={e}>{names.group(`escalation:${e}`)}</div>
                    ))}
                  </dd>
                  <dt>Rule</dt>
                  <dd>{modeText(r.mode, r.quorum)}</dd>
                  <dt>Due</dt>
                  <dd title={fullDate(r.dueAt)}>
                    {ago(r.dueAt)} <span className="muted small">then {r.onTimeout === "none" ? "it waits" : r.onTimeout}</span>
                  </dd>
                </>
              ) : (
                <>
                  <dt>Review</dt>
                  <dd>Not needed: approved by policy</dd>
                </>
              )}
              <dt>Risk</dt>
              <dd>
                <Chip tone={`risk-${a.risk}`}>{a.risk}</Chip>
              </dd>
            </dl>
          </section>
          {revisions.length > 1 && (
            <section className="card meta">
              <h3>Revisions</h3>
              <ol className="revisions">
                {revisions.map((v) => (
                  <li key={v.id}>
                    <a href={`#/artifacts/${v.id}`} className={v.id === a.id ? "current" : ""}>
                      Revision {v.revision}
                    </a>{" "}
                    <Badge status={v.status} />
                  </li>
                ))}
              </ol>
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}

const modeText = (mode: string, quorum?: number) =>
  ({ single: "The first verdict decides", any: "Any one approval", all: "Every group approves", quorum: `${quorum ?? 1} approvals`, sequential: "Each group in order" })[mode] ?? mode;

// ── People ─────────────────────────────────────────────────────────────────

function NewPerson({ ws }: { ws: Workspace }) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [personas, setPersonas] = useState<string[]>([]);
  const { busy, error, run } = useAction();
  const first = !ws.people.length;

  const submit = async () => {
    let id = "";
    const ok = await run(async () => {
      const p = await api<Person>("POST", "/api/people", { name: name.trim(), email: email.trim(), personaIds: personas });
      id = p.id;
    });
    if (ok) {
      setActing(id);
      go("/");
    }
  };

  return (
    <div className="page narrow">
      <header className="page-head">
        <div>
          <h1>{first ? "Welcome to Arsenale Workspace" : "Add a person"}</h1>
          <p className="muted">
            {first
              ? "People propose work and decide on what agents bring back. Start by adding yourself."
              : "Their roles decide which artifacts review policies route to them."}
          </p>
        </div>
      </header>
      <form
        className="card form"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label>
          Name
          <input required value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </label>
        <label>
          Email <span className="muted small">optional</span>
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <fieldset>
          <legend>Roles</legend>
          {ws.personas.map((p) => (
            <label key={p.id} className="check">
              <input type="checkbox" checked={personas.includes(p.id)} onChange={(e) => setPersonas((s) => (e.target.checked ? [...s, p.id] : s.filter((x) => x !== p.id)))} />
              <span>
                <strong>{p.name}</strong>
                <span className="muted small"> {p.description}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {error && <div className="error">{error}</div>}
        <div className="actions">
          {!first && (
            <a className="btn" href="#/">
              Cancel
            </a>
          )}
          <button type="submit" className="btn btn-primary" disabled={busy || !name.trim() || !personas.length}>
            {first ? "Get started" : "Add person"}
          </button>
        </div>
      </form>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);

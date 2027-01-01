import DOMPurify from "dompurify";
import { marked } from "marked";
import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Artifact, Event, Person, Proposal, QueueItem, Review } from "@arsenale/spec";
import { api, reloadAuth, useAuth, useData, useLive } from "./api";
import { DelegatesPage } from "./delegates";
import { EditPerson, NewPerson, PeoplePage } from "./people";
import { ProjectsPage, type Project } from "./projects";
import { SettingsPage } from "./settings";
import { JoinPage, SetupPage, SignInPage } from "./sign-in";
import { ago, Badge, Chip, Empty, fullDate, go, kindLabel, Loading, Tabs, useAction, useNames, useRoute, type Names, type Workspace } from "./ui";

// Links in agent-written markdown open in a new tab, without access to this page.
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

// ── Types the API returns ──────────────────────────────────────────────────

type ProposalRow = Proposal & { artifactCounts: { total: number; inReview: number } };
type ArtifactRow = Artifact & { proposalTitle: string };
type QueueEntry = QueueItem & { artifact: Artifact; proposal: { id: string; kind: string; title: string } };

// ── Small components ───────────────────────────────────────────────────────

function Markdown({ text }: { text: string }) {
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true }) as string), [text]);
  return <div className="prose" dangerouslySetInnerHTML={{ __html: html }} />;
}

function Activity({ events: all, names }: { events: Event[]; names: Names }) {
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

/** Who is looking decides what there is: joining by link, setup, signing in, or the workspace. */
function App() {
  const route = useRoute();
  const auth = useAuth();
  const join = /^\/join\/([^/]+)$/.exec(route);
  if (join) return <JoinPage key={join[1]} code={join[1]!} />;
  if (!auth.data) return <Loading error={auth.error} />;
  if (auth.data.state === "setup") return <SetupPage people={auth.data.people} personas={auth.data.personas} />;
  if (auth.data.state === "signed_out") return <SignInPage />;
  return <Shell key={auth.data.person.id} route={route} signedIn={auth.data.person} />;
}

function Shell({ route, signedIn }: { route: string; signedIn: Person }) {
  useLive();
  const ws = useData<Workspace>("/api/workspace");
  const queue = useData<{ items: QueueEntry[] }>("/api/queue");
  const names = useNames(ws.data);
  const signOut = useAction();

  if (!ws.data) return <Loading error={ws.error} />;
  const me = ws.data.people.find((p) => p.id === signedIn.id) ?? signedIn;

  const waiting = queue.data?.items.filter((i) => i.state === "awaiting_human" || i.state === "delegate_pending").length ?? 0;
  const nav: [string, string, number?][] = [
    ["/", "Waiting on you", waiting],
    ["/proposals", "Proposals"],
    ["/artifacts", "Artifacts"],
    ["/projects", "Projects"],
    ["/delegates", "Your delegates"],
    ["/people", "People"],
    ["/settings", "Settings"],
  ];
  const active = (p: string) => (p === "/" ? route === "/" : route.startsWith(p) && route !== "/proposals/new");

  let page;
  let m: RegExpExecArray | null;
  if (route === "/") page = <QueuePage names={names} />;
  else if (route === "/proposals/new") page = <NewProposal />;
  else if (route === "/proposals") page = <ProposalsPage names={names} me={me} />;
  else if ((m = /^\/proposals\/([^/]+)$/.exec(route))) page = <ProposalPage id={m[1]!} names={names} me={me} />;
  else if (route === "/artifacts") page = <ArtifactsPage names={names} />;
  else if ((m = /^\/artifacts\/([^/]+)$/.exec(route))) page = <ArtifactPage id={m[1]!} names={names} me={me} />;
  else if (route === "/delegates") page = <DelegatesPage hasModel={ws.data.models.length > 0} />;
  else if (route === "/projects") page = <ProjectsPage />;
  else if (route === "/people") page = <PeoplePage names={names} me={me} />;
  else if (route === "/people/new") page = <NewPerson personas={ws.data.personas} />;
  else if ((m = /^\/people\/([^/]+)$/.exec(route))) page = <EditPerson key={m[1]} id={m[1]!} personas={ws.data.personas} />;
  else if (route === "/settings") page = <SettingsPage />;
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
          {nav.map(([p, label, count]) => (
            <a key={p} href={`#${p}`} className={active(p) ? "nav-item active" : "nav-item"} aria-current={active(p) ? "page" : undefined}>
              {label}
              {!!count && <span className="count">{count}</span>}
            </a>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div>
            <strong>{me.name}</strong>
            <div className="muted small">{me.roles.map((r) => names.personas.get(r.personaId) ?? r.personaId).join(" · ")}</div>
          </div>
          <button
            className="link small"
            disabled={signOut.busy}
            onClick={async () => {
              if (await signOut.run(() => api("POST", "/api/auth/sign-out"))) await reloadAuth();
            }}
          >
            Sign out
          </button>
          {signOut.error && <div className="error">{signOut.error}</div>}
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

function QueuePage({ names }: { names: Names }) {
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

function ProposalsPage({ names, me }: { names: Names; me: Person }) {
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
  const [project, setProject] = useState("");
  const projects = useData<Project[]>("/api/projects");
  const { busy, error, run } = useAction();
  const needsProject = kind !== "research";

  const submit = async (open: boolean) => {
    let id = "";
    const ok = await run(async () => {
      const p = await api<Proposal>("POST", "/api/proposals", {
        kind,
        title: title.trim(),
        body,
        systems: project ? [project] : [],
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
          <span>Project {!needsProject && <span className="muted small">optional</span>}</span>
          <select value={project} onChange={(e) => setProject(e.target.value)} required={needsProject}>
            <option value="">{needsProject ? "Choose a project" : "Not about a project"}</option>
            {projects.data?.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}
              </option>
            ))}
          </select>
          <span className="muted small">
            The agent works in its directory. <a href="#/projects">{projects.data?.length ? "Manage projects" : "Add a project first"}</a>
          </span>
        </label>
        {error && <div className="error">{error}</div>}
        <div className="actions">
          <button type="button" className="btn" disabled={busy || !title.trim()} onClick={() => submit(false)}>
            Save draft
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy || !title.trim() || (needsProject && !project)}>
            Propose
          </button>
        </div>
      </form>
    </div>
  );
}

function ProposalPage({ id, names, me }: { id: string; names: Names; me: Person }) {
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
                  <dt>Project</dt>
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

function ArtifactsPage({ names }: { names: Names }) {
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

function ArtifactPage({ id, names, me }: { id: string; names: Names; me: Person }) {
  const d = useData<{ artifact: Artifact; proposal: Proposal; reviews: Review[]; revisions: Artifact[]; activity: Event[] }>(`/api/artifacts/${id}`);
  const queue = useData<{ items: QueueEntry[] }>("/api/queue?include=open");
  const [comment, setComment] = useState("");
  const { busy, error, run } = useAction();
  useEffect(() => setComment(""), [id]);
  if (!d.data) return <Loading error={d.error} />;
  const { artifact: a, proposal: p, reviews, revisions } = d.data;
  const r = a.review;
  const waiting = queue.data?.items.find((i) => i.artifactId === id);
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
              {waiting?.state === "delegate_pending" && <p className="muted small">Your delegate hasn't looked at this yet. You don't have to wait for it.</p>}
              {waiting?.deferredBecause && (
                <p>
                  <span className="label">Your delegate left this for you</span> {waiting.deferredBecause}
                </p>
              )}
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

createRoot(document.getElementById("root")!).render(<App />);

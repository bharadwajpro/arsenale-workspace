/** Your delegates: what each may do for you, and what they did. */
import { useEffect, useState } from "react";
import type { DecisionLimits, DelegateKind, DelegateRun, DelegateTemplate, PersonDelegate, PrioritizationLimits, Risk } from "@arsenale/spec";
import { api, useData } from "./api";
import { ago, Chip, ErrorNote, FormCard, fullDate, kindLabel, Loading, useAction } from "./ui";

type Run = DelegateRun & { title?: string };
type Side = { delegate: PersonDelegate; templates: DelegateTemplate[]; runs: Run[] };
type Data = { decision: Side; prioritization: Side; artifactKinds: string[] };

const ABOUT: Record<DelegateKind, { title: string; does: string }> = {
  decision: { title: "Decision delegate", does: "Reviews artifacts for you within the limits below, and leaves the rest to you." },
  prioritization: { title: "Prioritization delegate", does: "Puts what's waiting on you in the order you would take it. It never approves or rejects anything." },
};

export function DelegatesPage({ hasModel }: { hasModel: boolean }) {
  const d = useData<Data>("/api/delegates");
  return (
    <div className="page narrow">
      <header className="page-head">
        <div>
          <h1>Your delegates</h1>
          <p className="muted">They act for you, by your instructions. Only you can see or change these settings.</p>
        </div>
      </header>
      {!hasModel && (
        <div className="notice page-notice">
          This server has no model of its own, so your delegates run where your personal token is: in the agents on the server machine, as Claude Code in a Rex tab, or in an MCP client connected as you. In a Rex tab, the decision delegate only recommends, and you decide. Without either, everything waits for you.
        </div>
      )}
      {!d.data ? (
        <Loading error={d.error} />
      ) : (
        <div className="col">
          {(["decision", "prioritization"] as const).map((kind) => (
            <section key={kind} className="col" aria-label={ABOUT[kind].title}>
              <DelegateForm kind={kind} saved={d.data![kind].delegate} templates={d.data![kind].templates} artifactKinds={d.data!.artifactKinds} />
              <Runs runs={d.data![kind].runs} />
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

type Draft = { version: number; enabled: boolean; instructions: string; limits: DecisionLimits | PrioritizationLimits; fromTemplate?: string };
const draftOf = (d: PersonDelegate): Draft => ({ version: d.version, enabled: d.enabled, instructions: d.instructions, limits: d.limits });

function DelegateForm({ kind, saved, templates, artifactKinds }: { kind: DelegateKind; saved: PersonDelegate; templates: DelegateTemplate[]; artifactKinds: string[] }) {
  const [draft, setDraft] = useState(() => draftOf(saved));
  const [dirty, setDirty] = useState(false);
  const [template, setTemplate] = useState(saved.templateId ?? templates[0]?.id ?? "");
  const [done, setDone] = useState(false);
  const { busy, error, run } = useAction();
  // Follow changes made elsewhere, unless there are unsaved ones here.
  useEffect(() => {
    if (!dirty && saved.version > draft.version) setDraft(draftOf(saved));
  }, [saved.version, dirty]);

  const change = (d: Partial<Draft>) => {
    setDraft((cur) => ({ ...cur, ...d }));
    setDirty(true);
    setDone(false);
  };
  const restart = () => {
    const t = templates.find((t) => t.id === template);
    if (!t || (draft.instructions.trim() && !confirm("Replace the instructions and limits with the template's? Nothing is saved until you press Save."))) return;
    change({ instructions: t.instructions, limits: t.limits, fromTemplate: t.id });
  };
  const save = async () => {
    const { version, ...input } = draft;
    const ok = await run(async () => {
      const next = await api<PersonDelegate>("PATCH", `/api/delegates/${kind}`, { ...input, expectedVersion: version });
      setDraft(draftOf(next));
    });
    if (!ok) return;
    setDirty(false);
    setDone(true);
  };
  const noInstructions = draft.enabled && !draft.instructions.trim();

  return (
    <FormCard onSubmit={save}>
      <div>
        <h2>{ABOUT[kind].title}</h2>
        <p className="muted">{ABOUT[kind].does}</p>
      </div>
      <label className="check">
        <input type="checkbox" role="switch" checked={draft.enabled} onChange={(e) => change({ enabled: e.target.checked })} />
        <span>
          <strong>On</strong>
          <span className="muted small"> {draft.enabled ? "It acts for you." : "It does nothing until you turn it on."}</span>
        </span>
      </label>
      <label>
        Instructions
        <textarea rows={10} maxLength={200_000} value={draft.instructions} onChange={(e) => change({ instructions: e.target.value })} placeholder="Write them as yourself: “Approve when…”" />
        {noInstructions && <span className="small warn">Without instructions it does nothing.</span>}
      </label>
      {templates.length > 0 && (
        <div className="inline-field">
          <label>
            Restart from a template
            <select value={template} onChange={(e) => setTemplate(e.target.value)}>
              {templates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="btn" disabled={busy} onClick={restart}>
            Use template
          </button>
        </div>
      )}
      <fieldset>
        <legend>Limits</legend>
        {kind === "decision" ? (
          <DecisionFields limits={draft.limits as DecisionLimits} onChange={(limits) => change({ limits })} artifactKinds={artifactKinds} />
        ) : (
          <PrioritizationFields limits={draft.limits as PrioritizationLimits} onChange={(limits) => change({ limits })} />
        )}
      </fieldset>
      {dirty && !busy && saved.version > draft.version && (
        <div className="notice">
          This delegate was changed somewhere else while you were editing.{" "}
          <button type="button" className="link" onClick={() => setDirty(false)}>
            Drop my edits and load it
          </button>
        </div>
      )}
      <ErrorNote>{error}</ErrorNote>
      <div className="actions">
        <span className="ok" role="status">
          {done && "Saved."}
        </span>
        <button type="submit" className="btn btn-primary" disabled={busy || !dirty}>
          Save
        </button>
      </div>
    </FormCard>
  );
}

function Check({ label, help, checked, onChange }: { label: string; help?: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        {label}
        {help && <span className="muted small"> {help}</span>}
      </span>
    </label>
  );
}

/** A 0 to 1 number, edited as a percentage. What is typed is kept as is; the form won't submit while it isn't valid. */
function Percent({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const [text, setText] = useState(String(Math.round(value * 100)));
  useEffect(() => {
    if (Number(text) / 100 !== value) setText(String(Math.round(value * 100)));
  }, [value]);
  return (
    <input
      type="number"
      min={0}
      max={100}
      step={1}
      required
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        if (e.target.checkValidity()) onChange(Number(e.target.value) / 100);
      }}
    />
  );
}

function DecisionFields({ limits, onChange, artifactKinds }: { limits: DecisionLimits; onChange: (l: DecisionLimits) => void; artifactKinds: string[] }) {
  const set = (l: Partial<DecisionLimits>) => onChange({ ...limits, ...l });
  const kinds = limits.artifactKinds;
  const [other, setOther] = useState("");
  const addOther = () => {
    const kind = other.trim().toLowerCase().replace(/\s+/g, "_");
    if (kind && kinds && !kinds.includes(kind)) set({ artifactKinds: [...kinds, kind] });
    setOther("");
  };
  return (
    <>
      <div className="fields">
        <label>
          Highest risk it may decide on
          <select value={limits.maxRisk} onChange={(e) => set({ maxRisk: e.target.value as Risk })}>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
          </select>
        </label>
        <label>
          Least confidence to act, in %
          <Percent value={limits.minConfidence} onChange={(minConfidence) => set({ minConfidence })} />
        </label>
      </div>
      <Check label="May request changes." help="Otherwise it only approves, or leaves it to you." checked={limits.mayReject} onChange={(mayReject) => set({ mayReject })} />
      <Check label="May decide on any kind of artifact." checked={kinds === null} onChange={(any) => set({ artifactKinds: any ? null : [...artifactKinds] })} />
      {kinds && (
        <fieldset className="nested">
          <legend>Only these kinds</legend>
          <div className="checks">
            {[...new Set([...artifactKinds, ...kinds])].map((k) => (
              <Check key={k} label={kindLabel(k)} checked={kinds.includes(k)} onChange={(on) => set({ artifactKinds: on ? [...kinds, k] : kinds.filter((x) => x !== k) })} />
            ))}
          </div>
          <div className="inline-field">
            <label>
              Another kind
              <input
                value={other}
                onChange={(e) => setOther(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  e.preventDefault();
                  addOther();
                }}
              />
            </label>
            <button type="button" className="btn" disabled={!other.trim()} onClick={addOther}>
              Add
            </button>
          </div>
          {!kinds.length && <span className="small warn">With no kinds picked, it decides on nothing.</span>}
        </fieldset>
      )}
    </>
  );
}

function PrioritizationFields({ limits, onChange }: { limits: PrioritizationLimits; onChange: (l: PrioritizationLimits) => void }) {
  return (
    <>
      <Check label="Order what's waiting on you." help="Only your own view changes." checked={limits.rankQueue} onChange={(rankQueue) => onChange({ ...limits, rankQueue })} />
      <Check
        label="Set the priority of proposals you made."
        help="It never changes a priority a person set."
        checked={limits.setProposalPriority}
        onChange={(setProposalPriority) => onChange({ ...limits, setProposalPriority })}
      />
    </>
  );
}

const OUTCOME: Record<DelegateRun["outcome"], [label: string, tone?: string]> = {
  approve: ["Approved", "risk-low"],
  reject: ["Requested changes", "risk-high"],
  defer: ["Left to you", "delegate"],
  skipped: ["Skipped"],
  ranked: ["Ordered", "review"],
  error: ["Failed", "risk-high"],
};

function Runs({ runs }: { runs: Run[] }) {
  return (
    <section className="card">
      <h3>Recent runs</h3>
      {!runs.length ? (
        <p className="muted">It hasn't run yet.</p>
      ) : (
        <ul className="plain-list runs">
          {runs.map((r) => {
            const [label, tone] = OUTCOME[r.outcome];
            return (
              <li key={r.id}>
                <div>
                  {r.subject.type === "artifact" ? <a href={`#/artifacts/${r.subject.id}`}>{r.title ?? r.subject.id}</a> : "What's waiting on you"} <Chip tone={tone}>{label}</Chip>{" "}
                  <span className="muted small">
                    {r.confidence !== undefined && `confidence ${Math.round(r.confidence * 100)}% · `}
                    <span title={fullDate(r.at)}>{ago(r.at)}</span>
                  </span>
                </div>
                {r.rationale && <p className="review-comment">{r.rationale}</p>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

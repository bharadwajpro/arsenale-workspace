/** Pieces the pages share: routing, formatting and small components. */
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { Actor, Agent, Person, Persona } from "@arsenale/spec";
import { refresh } from "./api";

export type Workspace = { people: Person[]; personas: Persona[]; agents: Agent[]; models: string[] };
export type Names = ReturnType<typeof useNames>;

// ── Routing (hash based, so the server only serves one page) ────────────────

export function useRoute() {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = () => setHash(location.hash);
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return hash.replace(/^#/, "") || "/";
}
export const go = (path: string) => (location.hash = path);

// ── Formatting ─────────────────────────────────────────────────────────────

export function ago(iso: string) {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  const fut = s < 0;
  const a = Math.abs(s);
  const v = a < 60 ? "just now" : a < 3600 ? `${Math.round(a / 60)}m` : a < 86400 ? `${Math.round(a / 3600)}h` : `${Math.round(a / 86400)}d`;
  if (v === "just now") return v;
  return fut ? `in ${v}` : `${v} ago`;
}
export const fullDate = (iso: string) => new Date(iso).toLocaleString();

const KIND_LABEL: Record<string, string> = { research: "Research", improvement: "Improvement", new_project: "New project" };
export const kindLabel = (k: string) => KIND_LABEL[k] ?? k.replace(/[_-]/g, " ").replace(/^./, (c) => c.toUpperCase());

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

export function useNames(ws?: Workspace) {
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

export function Badge({ status }: { status: string }) {
  return <span className={`badge badge-${status}`}>{STATUS_LABEL[status] ?? status}</span>;
}

export function Chip({ children, tone }: { children: ReactNode; tone?: string }) {
  return <span className={`chip ${tone ? `chip-${tone}` : ""}`}>{children}</span>;
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {children && <p className="muted">{children}</p>}
    </div>
  );
}

export function Loading({ error }: { error?: Error }) {
  if (error) return <ErrorNote>{error.message}</ErrorNote>;
  return <div className="muted pad">Loading…</div>;
}

export function Tabs<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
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

export function useAction() {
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
      const message = e instanceof Error ? e.message : String(e);
      setError(message.charAt(0).toUpperCase() + message.slice(1));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

export function ErrorNote({ children }: { children?: ReactNode }) {
  if (!children) return null;
  return (
    <div className="error" role="alert">
      {children}
    </div>
  );
}

/** A form in a card: runs `onSubmit` without reloading the page. */
export function FormCard({ onSubmit, children }: { onSubmit: () => void; children: ReactNode }) {
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit();
  };
  return (
    <form className="card form" onSubmit={submit}>
      {children}
    </form>
  );
}

/** A secret or link that is shown once, with a copy button. */
export function CopyField({ label, value }: { label: string; value: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    input.current?.select();
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {} // No clipboard access (plain http): the text is selected, ready to copy by hand.
  };
  return (
    <div className="copy">
      <input ref={input} readOnly value={value} aria-label={label} onFocus={(e) => e.target.select()} />
      <button type="button" className="btn" onClick={copy}>
        <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
      </button>
    </div>
  );
}

// ── Forms about a person ───────────────────────────────────────────────────

export type PersonDraft = { name: string; email: string; personaIds: string[] };
export const emptyPerson: PersonDraft = { name: "", email: "", personaIds: [] };
export const personReady = (d: PersonDraft) => !!d.name.trim() && d.personaIds.length > 0;

/** Name, email and roles: used by setup, adding and editing a person. */
export function PersonFields({ value, onChange, personas }: { value: PersonDraft; onChange: (d: PersonDraft) => void; personas: Persona[] }) {
  const toggle = (id: string, on: boolean) => onChange({ ...value, personaIds: on ? [...value.personaIds, id] : value.personaIds.filter((x) => x !== id) });
  return (
    <>
      <label>
        Name
        <input required maxLength={200} value={value.name} onChange={(e) => onChange({ ...value, name: e.target.value })} autoComplete="off" />
      </label>
      <label>
        <span>
          Email <span className="muted small">optional</span>
        </span>
        <input type="email" value={value.email} onChange={(e) => onChange({ ...value, email: e.target.value })} autoComplete="off" />
      </label>
      <fieldset>
        <legend>Roles</legend>
        {personas.map((p) => (
          <label key={p.id} className="check">
            <input type="checkbox" checked={value.personaIds.includes(p.id)} onChange={(e) => toggle(p.id, e.target.checked)} />
            <span>
              <strong>{p.name}</strong>
              <span className="muted small"> {p.description}</span>
            </span>
          </label>
        ))}
      </fieldset>
    </>
  );
}

export function NewPassword({ value, onChange, label = "Password" }: { value: string; onChange: (v: string) => void; label?: string }) {
  return (
    <label>
      {label}
      <input type="password" required minLength={8} maxLength={1000} value={value} onChange={(e) => onChange(e.target.value)} autoComplete="new-password" />
      <span className="muted small">At least 8 characters.</span>
    </label>
  );
}

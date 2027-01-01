/** Settings: your password, and the tokens that let agents and MCP clients in. */
import { useState } from "react";
import { api, useData } from "./api";
import { ago, Chip, CopyField, ErrorNote, FormCard, fullDate, Loading, NewPassword, useAction } from "./ui";

/** The kinds people can create. */
type Kind = "agent" | "personal";
type Token = { id: string; name: string; kind: Kind | "delegate"; createdAt: string; lastUsedAt: string | null };

const KINDS: [Kind, string, string][] = [
  ["personal", "Personal", "For an MCP client you use yourself, like Claude Code. It acts as you."],
  ["agent", "Agent", "For software that does the work. It can pick up proposals and submit artifacts, but never act as a person."],
];

export function SettingsPage() {
  return (
    <div className="page narrow">
      <header className="page-head">
        <h1>Settings</h1>
      </header>
      <div className="col">
        <Tokens />
        <Password />
      </div>
    </div>
  );
}

function Tokens() {
  const list = useData<Token[]>("/api/tokens");
  const [kind, setKind] = useState<Kind>("personal");
  const [name, setName] = useState("");
  const [created, setCreated] = useState<{ id: string; name: string; kind: Kind; token: string }>();
  const create = useAction();
  const revoke = useAction();
  const url = `${location.origin}/mcp`;

  const submit = () =>
    create.run(async () => {
      const r = await api<{ id: string; token: string }>("POST", "/api/tokens", { name, kind });
      setCreated({ ...r, name: name.trim(), kind });
      setName("");
    });

  return (
    <>
      <section className="card">
        <h3>Tokens</h3>
        <p className="muted">
          Agents and MCP clients connect to <code>{url}</code> with a token. Everyone here sees agent and delegate tokens; only you see your personal ones.
        </p>
        {!list.data ? (
          <Loading error={list.error} />
        ) : !list.data.length ? (
          <p className="muted">No tokens yet.</p>
        ) : (
          <ul className="plain-list">
            {list.data.map((t) => (
              <li key={t.id} className="row row-wrap">
                <div className="row-main">
                  <div className="row-title">{t.name}</div>
                  <div className="row-sub muted">
                    Created <span title={fullDate(t.createdAt)}>{ago(t.createdAt)}</span> ·{" "}
                    {t.lastUsedAt ? <span title={fullDate(t.lastUsedAt)}>last used {ago(t.lastUsedAt)}</span> : "never used"}
                  </div>
                </div>
                <div className="row-side">
                  <Chip tone={t.kind === "agent" ? "review" : undefined}>{t.kind === "agent" ? "Agent" : "Personal"}</Chip>
                  <button
                    className="btn btn-danger"
                    disabled={revoke.busy}
                    aria-label={`Revoke ${t.name}`}
                    onClick={() =>
                      confirm(`Revoke "${t.name}"? Whatever uses it stops working at once.`) &&
                      revoke.run(async () => {
                        await api("DELETE", `/api/tokens/${t.id}`);
                        if (created?.id === t.id) setCreated(undefined);
                      })
                    }
                  >
                    Revoke
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <ErrorNote>{revoke.error}</ErrorNote>
      </section>

      {created && (
        <section className="card review-box" aria-live="polite">
          <h3>New token: {created.name}</h3>
          <p>Copy it now. It isn't shown again.</p>
          <CopyField label={`Token ${created.name}`} value={created.token} />
          {created.kind === "personal" ? (
            <>
              <p>To connect Claude Code as yourself:</p>
              <CopyField label="Command for Claude Code" value={`claude mcp add --transport http arsenale ${url} --header "Authorization: Bearer ${created.token}"`} />
            </>
          ) : (
            <p className="muted small">
              For <code>bun agents</code> on another machine, set it as <code>ARSENALE_TOKEN</code>.
            </p>
          )}
        </section>
      )}

      <FormCard onSubmit={submit}>
        <h3>Create a token</h3>
        <fieldset>
          <legend>Kind</legend>
          {KINDS.map(([k, label, help]) => (
            <label key={k} className="check">
              <input type="radio" name="token-kind" checked={kind === k} onChange={() => setKind(k)} />
              <span>
                <strong>{label}</strong>
                <span className="muted small"> {help}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <label>
          Name
          <input required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} placeholder="What will use it" />
        </label>
        <ErrorNote>{create.error}</ErrorNote>
        <div className="actions">
          <button type="submit" className="btn btn-primary" disabled={create.busy || !name.trim()}>
            Create token
          </button>
        </div>
      </FormCard>
    </>
  );
}

function Password() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [done, setDone] = useState(false);
  const { busy, error, run } = useAction();
  const submit = async () => {
    setDone(false);
    if (!(await run(() => api("POST", "/api/auth/password", { current, next })))) return;
    setCurrent("");
    setNext("");
    setDone(true);
  };
  return (
    <FormCard onSubmit={submit}>
      <h3>Change your password</h3>
      <label>
        Current password
        <input type="password" required value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" />
      </label>
      <NewPassword label="New password" value={next} onChange={setNext} />
      <p className="muted small">This signs you out everywhere else. Your tokens keep working.</p>
      <ErrorNote>{error}</ErrorNote>
      <div className="actions">
        <span className="ok" role="status">
          {done && "Password changed."}
        </span>
        <button type="submit" className="btn btn-primary" disabled={busy || !current || next.length < 8}>
          Change password
        </button>
      </div>
    </FormCard>
  );
}

/** What people see before they are signed in: setup, signing in, and joining by link. */
import { useEffect, useState, type ReactNode } from "react";
import type { Person, Persona } from "@arsenale/spec";
import { api, reloadAuth } from "./api";
import { emptyPerson, ErrorNote, FormCard, go, Loading, NewPassword, PersonFields, personReady, useAction } from "./ui";

function Welcome({ title, children, lede }: { title: string; lede: string; children?: ReactNode }) {
  return (
    <main className="page narrow">
      <header className="page-head">
        <div>
          <div className="brand welcome-brand">
            <span className="brand-mark">A</span>
            <span>
              Arsenale
              <small>Workspace</small>
            </span>
          </div>
          <h1>{title}</h1>
          <p className="muted">{lede}</p>
        </div>
      </header>
      {children}
    </main>
  );
}

/** First run: nobody has a password yet. */
export function SetupPage({ people, personas }: { people: { id: string; name: string }[]; personas: Persona[] }) {
  const [personId, setPersonId] = useState(people[0]?.id ?? "");
  const [person, setPerson] = useState(emptyPerson);
  const [password, setPassword] = useState("");
  const { busy, error, run } = useAction();

  const submit = async () => {
    await run(() => api("POST", "/api/auth/setup", personId ? { personId, password } : { ...person, password }));
    // Also after an error: someone else may have set the workspace up meanwhile.
    await reloadAuth();
  };

  return (
    <Welcome title="Welcome to Arsenale Workspace" lede="People propose work and decide on what agents bring back. Start by setting up your own sign-in.">
      <FormCard onSubmit={submit}>
        {people.length > 0 && (
          <label>
            Who are you?
            <select value={personId} onChange={(e) => setPersonId(e.target.value)}>
              {people.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
              <option value="">Someone new</option>
            </select>
          </label>
        )}
        {!personId && <PersonFields value={person} onChange={setPerson} personas={personas} />}
        <NewPassword value={password} onChange={setPassword} />
        <ErrorNote>{error}</ErrorNote>
        <div className="actions">
          <button type="submit" className="btn btn-primary" disabled={busy || password.length < 8 || (!personId && !personReady(person))}>
            Get started
          </button>
        </div>
      </FormCard>
    </Welcome>
  );
}

export function SignInPage() {
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const { busy, error, run } = useAction();
  const submit = async () => {
    if (await run(() => api<{ person: Person }>("POST", "/api/auth/sign-in", { login, password }))) await reloadAuth();
    else setPassword("");
  };
  return (
    <Welcome title="Sign in" lede="Use your name or email, and your password.">
      <FormCard onSubmit={submit}>
        <label>
          Name or email
          <input required value={login} onChange={(e) => setLogin(e.target.value)} autoComplete="username" autoFocus />
        </label>
        <label>
          Password
          <input type="password" required value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
        </label>
        <ErrorNote>{error}</ErrorNote>
        <div className="actions">
          <button type="submit" className="btn btn-primary" disabled={busy || !login.trim() || !password}>
            Sign in
          </button>
        </div>
      </FormCard>
      <p className="muted small">New here? Ask someone in the workspace for an invite link. Forgot your password? Ask whoever runs the server for a reset link.</p>
    </Welcome>
  );
}

/** A one-time link: an invite, or a password reset. */
export function JoinPage({ code }: { code: string }) {
  const [name, setName] = useState<string>();
  const [gone, setGone] = useState<Error>();
  const [password, setPassword] = useState("");
  const { busy, error, run } = useAction();
  useEffect(() => {
    api<{ name: string }>("POST", "/api/auth/join/check", { code }).then((r) => setName(r.name), setGone);
  }, [code]);

  if (gone) {
    return (
      <Welcome title="This link doesn't work" lede={gone.message}>
        <a href="#/">Go to the workspace</a>
      </Welcome>
    );
  }
  if (name === undefined) return <Loading />;

  const submit = async () => {
    if (!(await run(() => api("POST", "/api/auth/join", { code, password })))) return;
    await reloadAuth();
    go("/");
  };
  return (
    <Welcome title={`Hello, ${name}`} lede="Choose a password. You'll sign in with your name or email and this password.">
      <FormCard onSubmit={submit}>
        <input type="text" value={name} readOnly hidden autoComplete="username" />
        <NewPassword value={password} onChange={setPassword} />
        <ErrorNote>{error}</ErrorNote>
        <div className="actions">
          <button type="submit" className="btn btn-primary" disabled={busy || password.length < 8}>
            Set password and sign in
          </button>
        </div>
      </FormCard>
    </Welcome>
  );
}

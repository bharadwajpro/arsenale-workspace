/** People: who is here, what roles they hold, and inviting them. */
import { useEffect, useState } from "react";
import type { Person, Persona } from "@arsenale/spec";
import { api, useData } from "./api";
import { Chip, CopyField, emptyPerson, ErrorNote, FormCard, go, Loading, PersonFields, personReady, useAction, type Names, type PersonDraft } from "./ui";

type Row = Person & { joined: boolean };

function InviteLink({ name, code }: { name: string; code: string }) {
  return (
    <section className="card review-box" aria-live="polite">
      <h3>Invite link for {name}</h3>
      <p>Send it to them. They choose their own password. It works once, within 7 days, and is only shown now.</p>
      <CopyField label={`Invite link for ${name}`} value={`${location.origin}${location.pathname}#/join/${code}`} />
    </section>
  );
}

export function PeoplePage({ names, me }: { names: Names; me: Person }) {
  const list = useData<Row[]>("/api/people");
  const [invite, setInvite] = useState<{ name: string; code: string }>();
  const { busy, error, run } = useAction();
  const newLink = (p: Row) =>
    run(async () => {
      const { code } = await api<{ code: string }>("POST", `/api/people/${p.id}/invite`);
      setInvite({ name: p.name, code });
    });
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>People</h1>
          <p className="muted">Their roles decide which artifacts review policies route to them.</p>
        </div>
        <a className="btn btn-primary" href="#/people/new">
          Add a person
        </a>
      </header>
      <div className="col">
        <ErrorNote>{error}</ErrorNote>
        {invite && <InviteLink {...invite} />}
        {!list.data ? (
          <Loading error={list.error} />
        ) : (
          <ul className="list">
            {list.data.map((p) => (
              <li key={p.id} className="row row-wrap">
                <div className="row-main">
                  <div className="row-title">
                    {p.name} {p.id === me.id && <span className="muted small">you</span>}
                  </div>
                  <div className="row-sub muted">
                    {p.roles.map((r) => names.personas.get(r.personaId) ?? r.personaId).join(" · ")}
                    {p.email && <> · {p.email}</>}
                  </div>
                </div>
                <div className="row-side">
                  {!p.active ? <Chip>Deactivated</Chip> : p.joined ? <Chip tone="risk-low">Joined</Chip> : <Chip tone="delegate">Not joined yet</Chip>}
                  {p.active && !p.joined && (
                    <button className="btn" disabled={busy} onClick={() => newLink(p)} aria-label={`New invite link for ${p.name}`}>
                      New invite link
                    </button>
                  )}
                  <a className="btn" href={`#/people/${p.id}`} aria-label={`Edit ${p.name}`}>
                    Edit
                  </a>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

const Back = () => (
  <a className="back" href="#/people">
    ← People
  </a>
);

export function NewPerson({ personas }: { personas: Persona[] }) {
  const [draft, setDraft] = useState(emptyPerson);
  const [added, setAdded] = useState<{ name: string; code: string }>();
  const { busy, error, run } = useAction();
  const submit = () =>
    run(async () => {
      const r = await api<{ person: Person; code: string }>("POST", "/api/people", draft);
      setAdded({ name: r.person.name, code: r.code });
      setDraft(emptyPerson);
    });
  return (
    <div className="page narrow">
      <Back />
      <header className="page-head">
        <div>
          <h1>{added ? `${added.name} was added` : "Add a person"}</h1>
          {!added && <p className="muted">You get an invite link to send them.</p>}
        </div>
      </header>
      {added ? (
        <div className="col">
          <InviteLink {...added} />
          <div className="actions">
            <button className="btn" onClick={() => setAdded(undefined)}>
              Add another
            </button>
            <a className="btn btn-primary" href="#/people">
              Done
            </a>
          </div>
        </div>
      ) : (
        <FormCard onSubmit={submit}>
          <PersonFields value={draft} onChange={setDraft} personas={personas} />
          <ErrorNote>{error}</ErrorNote>
          <div className="actions">
            <a className="btn" href="#/people">
              Cancel
            </a>
            <button type="submit" className="btn btn-primary" disabled={busy || !personReady(draft)}>
              Add person
            </button>
          </div>
        </FormCard>
      )}
    </div>
  );
}

export function EditPerson({ id, personas }: { id: string; personas: Persona[] }) {
  const list = useData<Row[]>("/api/people");
  const person = list.data?.find((p) => p.id === id);
  // The draft belongs to the revision it started from, so live updates never overwrite typing.
  const [draft, setDraft] = useState<PersonDraft & { rev: number }>();
  const { busy, error, run } = useAction();
  const load = (p: Person) =>
    setDraft({ name: p.name, email: p.email ?? "", personaIds: p.roles.map((r) => r.personaId).filter((r) => personas.some((x) => x.id === r)), rev: p.rev });
  useEffect(() => {
    if (person && !draft) load(person);
  }, [person, draft]);

  if (list.data && !person) return <ErrorNote>There is no such person.</ErrorNote>;
  if (!person || !draft) return <Loading error={list.error} />;
  const submit = async () => {
    if (await run(() => api("PATCH", `/api/people/${id}`, draft))) go("/people");
  };
  return (
    <div className="page narrow">
      <Back />
      <header className="page-head">
        <h1>Edit {person.name}</h1>
      </header>
      <FormCard onSubmit={submit}>
        <PersonFields value={draft} onChange={(d) => setDraft({ ...d, rev: draft.rev })} personas={personas} />
        {person.rev > draft.rev && !busy && (
          <div className="notice">
            Someone changed this person while you were editing.{" "}
            <button type="button" className="link" onClick={() => load(person)}>
              Load their changes
            </button>
          </div>
        )}
        <ErrorNote>{error}</ErrorNote>
        <div className="actions">
          <a className="btn" href="#/people">
            Cancel
          </a>
          <button type="submit" className="btn btn-primary" disabled={busy || !personReady(draft)}>
            Save
          </button>
        </div>
      </FormCard>
    </div>
  );
}

/** Projects: the directories on the server's machine that agents may work in. */
import { useState } from "react";
import { api, useData } from "./api";
import { Empty, ErrorNote, FormCard, Loading, useAction } from "./ui";

export type Project = { name: string; directory: string };

export function ProjectsPage() {
  const list = useData<Project[]>("/api/projects");
  const [name, setName] = useState("");
  const [directory, setDirectory] = useState("");
  const [create, setCreate] = useState(false);
  const add = useAction();
  const remove = useAction();
  const submit = async () => {
    if (!(await add.run(() => api("POST", "/api/projects", { name, directory, create })))) return;
    setName("");
    setDirectory("");
    setCreate(false);
  };
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Projects</h1>
          <p className="muted">Where agents work. Each job opens Claude Code in a new Rex tab, in the project's directory.</p>
        </div>
      </header>
      <div className="col">
        <ErrorNote>{remove.error}</ErrorNote>
        {!list.data ? (
          <Loading error={list.error} />
        ) : !list.data.length ? (
          <Empty title="No projects yet">Add one below to propose changes to it.</Empty>
        ) : (
          <ul className="list">
            {list.data.map((p) => (
              <li key={p.name} className="row row-wrap">
                <div className="row-main">
                  <div className="row-title">{p.name}</div>
                  <div className="row-sub muted">{p.directory}</div>
                </div>
                <div className="row-side">
                  <button
                    className="btn"
                    disabled={remove.busy}
                    aria-label={`Remove ${p.name}`}
                    onClick={() => confirm(`Remove ${p.name}? Its directory stays as it is, but agents stop working there.`) && remove.run(() => api("DELETE", `/api/projects/${encodeURIComponent(p.name)}`))}
                  >
                    Remove
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <FormCard onSubmit={submit}>
          <h3>Add a project</h3>
          <label>
            Name
            <input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
          </label>
          <label>
            Directory
            <input required value={directory} onChange={(e) => setDirectory(e.target.value)} placeholder="~/Projects/my-app" autoComplete="off" spellCheck={false} />
            <span className="muted small">On the machine the workspace runs on. For changes to come back as pull requests, it needs a git repository on GitHub.</span>
          </label>
          <label className="check">
            <input type="checkbox" checked={create} onChange={(e) => setCreate(e.target.checked)} />
            <span>
              <strong>Create this directory</strong>
              <span className="muted small"> if it doesn't exist. The builder makes it when it starts on a "New project" proposal.</span>
            </span>
          </label>
          <ErrorNote>{add.error}</ErrorNote>
          <div className="actions">
            <button type="submit" className="btn btn-primary" disabled={add.busy || !name.trim() || !directory.trim()}>
              Add project
            </button>
          </div>
        </FormCard>
      </div>
    </div>
  );
}

/** Projects: the directories on the server's machine that agents may work in. */
import { useState } from "react";
import { api, useData } from "./api";
import { DirectoryTree } from "./directories";
import { Empty, ErrorNote, FormCard, Loading, useAction } from "./ui";

export type Project = { name: string; directory: string };

/** A directory name for a new project, from its name. */
const directoryName = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "") || "my-app";

export function ProjectsPage() {
  const list = useData<Project[]>("/api/projects");
  const [name, setName] = useState("");
  const [directory, setDirectory] = useState("");
  const [create, setCreate] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [picked, setPicked] = useState("");
  const add = useAction();
  const remove = useAction();
  const submit = async () => {
    if (!(await add.run(() => api("POST", "/api/projects", { name, directory, create })))) return;
    setName("");
    setDirectory("");
    setCreate(false);
    setBrowsing(false);
    setPicked("");
  };
  const pick = (path: string) => {
    setPicked(path);
    setDirectory(path);
    setCreate(false);
  };
  const createInside = () => {
    setDirectory(`${picked.replace(/\/$/, "")}/${directoryName(name)}`);
    setCreate(true);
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
          <div className="inline-field">
            <label>
              Directory
              <input required value={directory} onChange={(e) => setDirectory(e.target.value)} placeholder="~/Projects/my-app" autoComplete="off" spellCheck={false} />
            </label>
            <button type="button" className="btn" aria-expanded={browsing} onClick={() => setBrowsing(!browsing)}>
              Browse
            </button>
          </div>
          {browsing && (
            <>
              <DirectoryTree picked={directory} onPick={pick} />
              {picked && (
                <p className="small">
                  <button type="button" className="link" onClick={createInside}>
                    Start a new directory in {picked}
                  </button>
                </p>
              )}
            </>
          )}
          <p className="muted small">On the machine the workspace runs on. For changes to come back as pull requests, it needs a git repository on GitHub.</p>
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

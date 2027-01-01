/** A tree of the directories on the server's machine, to pick one from instead of typing its path. */
import { useState } from "react";
import { useData } from "./api";
import { Chip, ErrorNote } from "./ui";

type Entry = { name: string; path: string; git: boolean };
type Listing = { path: string; parent: string | null; directories: Entry[] };

type Picking = { picked: string; onPick: (path: string) => void };

const listingUrl = (path?: string) => `/api/directories${path === undefined ? "" : `?path=${encodeURIComponent(path)}`}`;

/** Starts at the home directory of the user the server runs as. Directories load when they are opened. */
export function DirectoryTree({ picked, onPick }: Picking) {
  const [root, setRoot] = useState<string>();
  const { data, error } = useData<Listing>(listingUrl(root));
  return (
    <div className="tree" role="group" aria-label="Directories on the server's machine">
      {data && (
        <div className="tree-row">
          <button type="button" className="tree-toggle" disabled={data.parent === null} aria-label="Go to the parent directory" title="Parent directory" onClick={() => setRoot(data.parent!)}>
            ↑
          </button>
          <PickButton path={data.path} label={data.path} picked={picked} onPick={onPick} />
        </div>
      )}
      <Children data={data} error={error} picked={picked} onPick={onPick} />
      {/* A directory that can't be read has no listing to go up from. */}
      {error && !data && root !== undefined && (
        <button type="button" className="link small" onClick={() => setRoot(undefined)}>
          Back to the home directory
        </button>
      )}
    </div>
  );
}

function Children({ data, error, ...picking }: { data?: Listing; error?: Error } & Picking) {
  if (!data) return error ? <ErrorNote>{error.message}</ErrorNote> : <div className="tree-note muted small">Loading…</div>;
  if (!data.directories.length) return <div className="tree-note muted small">No directories in here</div>;
  return (
    <ul>
      {data.directories.map((d) => (
        <Directory key={d.path} entry={d} {...picking} />
      ))}
    </ul>
  );
}

function Directory({ entry, ...picking }: { entry: Entry } & Picking) {
  const [open, setOpen] = useState(false);
  const { data, error } = useData<Listing>(open ? listingUrl(entry.path) : null);
  return (
    <li>
      <div className="tree-row">
        <button type="button" className="tree-toggle" aria-expanded={open} aria-label={`Contents of ${entry.name}`} onClick={() => setOpen(!open)}>
          {open ? "▾" : "▸"}
        </button>
        <PickButton path={entry.path} label={entry.name} {...picking} />
        {entry.git && <Chip>git</Chip>}
      </div>
      {open && <Children data={data} error={error} {...picking} />}
    </li>
  );
}

function PickButton({ path, label, picked, onPick }: { path: string; label: string } & Picking) {
  return (
    <button type="button" className={path === picked ? "tree-name active" : "tree-name"} aria-pressed={path === picked} onClick={() => onPick(path)}>
      {label}
    </button>
  );
}

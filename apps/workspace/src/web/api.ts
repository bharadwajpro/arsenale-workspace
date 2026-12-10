/** A small client for the workspace's JSON API, plus hooks that refresh on live events. */
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

const AS_KEY = "arsenale.as";

export const getActing = () => localStorage.getItem(AS_KEY);
export const setActing = (personId: string) => {
  localStorage.setItem(AS_KEY, personId);
  bump();
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const as = getActing();
  const res = await fetch(path, {
    method,
    headers: { "content-type": "application/json", ...(as ? { "x-arsenale-as": `person:${as}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? "error", data.message ?? res.statusText);
  return data as T;
}

// ── Live updates: every engine event bumps a counter, and data hooks refetch. ──

let tick = 0;
const listeners = new Set<() => void>();
function bump() {
  tick++;
  for (const l of listeners) l();
}
let source: EventSource | undefined;
let pending: ReturnType<typeof setTimeout> | undefined;
function connect() {
  if (source) return;
  source = new EventSource("/api/events");
  // Events come in bursts (one change writes several); refresh once per burst.
  source.addEventListener("change", () => {
    clearTimeout(pending);
    pending = setTimeout(bump, 150);
  });
}

export function useTick() {
  connect();
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => tick,
  );
}

export function useData<T>(path: string | null) {
  const t = useTick();
  const [state, setState] = useState<{ data?: T; error?: Error; path?: string | null }>({});
  const load = useCallback(() => {
    if (!path) return;
    api<T>("GET", path).then(
      (data) => setState({ data, path }),
      (error) => setState((s) => ({ ...s, error, path })),
    );
  }, [path]);
  useEffect(load, [load, t]);
  // Never show the previous page's data under a new path.
  const fresh = state.path === path;
  return { data: fresh ? state.data : undefined, error: fresh ? state.error : undefined, reload: load };
}

export const refresh = bump;

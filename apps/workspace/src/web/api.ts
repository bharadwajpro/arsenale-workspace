/** A small client for the workspace's JSON API, plus hooks for who is signed in and for live updates. */
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { Person, Persona } from "@arsenale/spec";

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
  const res = await fetch(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  // The session ended (signed out elsewhere, expired): show the sign-in page.
  if (res.status === 401 && data.error === "signed_out") reloadAuth();
  if (!res.ok) throw new ApiError(res.status, data.error ?? "error", data.message ?? res.statusText);
  return data as T;
}

// ── Who is signed in ──

export type AuthState =
  | { state: "setup"; people: { id: string; name: string }[]; personas: Persona[] }
  | { state: "signed_out" }
  | { state: "signed_in"; person: Person };

let auth: { data?: AuthState; error?: Error } = {};
let asked = 0;
const authListeners = new Set<() => void>();

/** Ask the server again who is signed in. */
export async function reloadAuth(): Promise<void> {
  const mine = ++asked;
  const next = await api<AuthState>("GET", "/api/auth").then(
    (data) => ({ data }),
    (error: Error) => ({ data: auth.data, error }),
  );
  if (mine !== asked) return; // a later question has a newer answer
  auth = next;
  for (const l of authListeners) l();
}

export function useAuth() {
  useEffect(() => {
    reloadAuth();
    // Another tab may have signed in or out.
    const onFocus = () => void reloadAuth();
    addEventListener("focus", onFocus);
    return () => removeEventListener("focus", onFocus);
  }, []);
  return useSyncExternalStore(
    (l) => {
      authListeners.add(l);
      return () => authListeners.delete(l);
    },
    () => auth,
  );
}

// ── Live updates: every engine event bumps a counter, and data hooks refetch. ──

let tick = 0;
const listeners = new Set<() => void>();
function bump() {
  tick++;
  for (const l of listeners) l();
}

/** Listen for changes while this component is shown. */
export function useLive() {
  useEffect(() => {
    let pending: ReturnType<typeof setTimeout> | undefined;
    const source = new EventSource("/api/events");
    // Events come in bursts (one change writes several); refresh once per burst.
    source.addEventListener("change", () => {
      clearTimeout(pending);
      pending = setTimeout(bump, 150);
    });
    return () => {
      clearTimeout(pending);
      source.close();
    };
  }, []);
}

function useTick() {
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

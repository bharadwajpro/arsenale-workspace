/**
 * Who may use this workspace: passwords, sessions, one-time links and tokens.
 *
 * People live in the Arsenale engine; this only adds what signing in needs, in its own tables in
 * the same SQLite file. Secrets are never stored: passwords as argon2id hashes, and session ids,
 * link codes and tokens (32 random bytes each) as SHA-256 hashes.
 */
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Engine } from "@arsenale/server";
import type { Person } from "@arsenale/spec";
import { HttpError } from "./http";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const SESSION_DAYS = 30;
const INVITE_DAYS = 7;
const MAX_FAILURES = 10;
const FAILURE_WINDOW = 15 * MINUTE;

export type TokenKind = "agent" | "personal" | "delegate";
/** Who an MCP token speaks for: any agent, the delegates people turned on, or one person. */
export type Caller = { kind: "agent" } | { kind: "delegate" } | { kind: "personal"; personId: string };
export type TokenInfo = { id: string; name: string; kind: TokenKind; createdAt: string; lastUsedAt: string | null };
type TokenRow = { id: string; kind: TokenKind; personId: string | null; used: number | null };

const secret = () => randomBytes(32).toString("base64url");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** A person by id, unless they don't exist or were deactivated. */
export async function activePerson(engine: Engine, id: string): Promise<Person | undefined> {
  const person = await engine.storage.collection<Person>("people").get(id);
  return person?.active ? person : undefined;
}

/** Check a new password and hash it. */
export async function hashPassword(password: unknown): Promise<string> {
  if (typeof password !== "string" || password.length < 8) throw new HttpError(400, "invalid", "a password needs at least 8 characters");
  if (password.length > 1000) throw new HttpError(400, "invalid", "that password is too long");
  return Bun.password.hash(password);
}

export class Auth {
  private db: Database;
  /** Checked when there is no password to check, so an unknown person takes as long as a wrong password. */
  private dummy = Bun.password.hash(secret());
  private failures = new Map<string, { count: number; until: number }>();

  constructor(
    path = ":memory:",
    private now: () => number = Date.now,
  ) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec("PRAGMA busy_timeout = 100; PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS auth_passwords (person_id TEXT PRIMARY KEY, hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS auth_sessions (hash TEXT PRIMARY KEY, person_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS auth_invites (hash TEXT PRIMARY KEY, person_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS auth_tokens (
        id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, name TEXT NOT NULL,
        person_id TEXT, created_at INTEGER NOT NULL, last_used_at INTEGER
      );
    `);
  }

  /**
   * Run writes in one transaction. The engine writes to the same file on its own connection and may
   * be between two steps of a transaction, so a busy database is retried without blocking it.
   */
  private async write<T>(fn: () => T): Promise<T> {
    for (let tries = 0; ; tries++) {
      try {
        return this.db.transaction(fn).immediate();
      } catch (e) {
        if (!String((e as { code?: string }).code).startsWith("SQLITE_BUSY") || tries >= 50) throw e;
        await Bun.sleep(20);
      }
    }
  }

  // ── Passwords ──────────────────────────────────────────────────────────────

  /** Setup is open until the first password exists. Passwords are only ever replaced, so it never reopens. */
  setupOpen = () => !this.db.query("SELECT 1 FROM auth_passwords LIMIT 1").get();

  private passwordHash = (personId: string) => (this.db.query("SELECT hash FROM auth_passwords WHERE person_id = ?").get(personId) as { hash: string } | null)?.hash;

  /** Ids of the people who have set a password. */
  joined = () => new Set((this.db.query("SELECT person_id AS id FROM auth_passwords").all() as { id: string }[]).map((r) => r.id));

  /** Setup: store the workspace's first password. False if someone else was first. */
  setFirstPassword(personId: string, hash: string): Promise<boolean> {
    return this.write(() => {
      if (!this.setupOpen()) return false;
      this.storePassword(personId, hash);
      return true;
    });
  }

  /** A new password ends the person's sessions and unused links. Call inside `write`. */
  private storePassword(personId: string, hash: string, keepSession?: string) {
    this.db.query("INSERT INTO auth_passwords (person_id, hash) VALUES (?, ?) ON CONFLICT (person_id) DO UPDATE SET hash = excluded.hash").run(personId, hash);
    this.db.query("DELETE FROM auth_sessions WHERE person_id = ? AND hash != ?").run(personId, keepSession ? sha256(keepSession) : "");
    this.db.query("DELETE FROM auth_invites WHERE person_id = ?").run(personId);
  }

  /** Find who is signing in. `login` is a name or an email; the address only counts failures. */
  async signIn(people: Person[], login: string, password: string, address: string): Promise<Person | undefined> {
    const wanted = login.trim().toLowerCase();
    return this.limited(`${address} ${sha256(wanted)}`, async () => {
      const joined = this.joined();
      // Two people can share a name: the password says which one it is.
      const matches = people.filter((p) => p.active && joined.has(p.id) && (p.email?.toLowerCase() === wanted || p.name.trim().toLowerCase() === wanted));
      if (!matches.length) await Bun.password.verify(password, await this.dummy);
      for (const p of matches) if (await Bun.password.verify(password, this.passwordHash(p.id)!)) return p;
      return undefined;
    });
  }

  /** Change a password, given the current one. Signs out the person's other sessions. */
  async changePassword(personId: string, session: string, current: string, next: unknown) {
    const ok = await this.limited(`change ${personId}`, async () => Bun.password.verify(current, this.passwordHash(personId) ?? (await this.dummy)));
    if (!ok) throw new HttpError(403, "forbidden", "the current password is wrong");
    const hash = await hashPassword(next);
    await this.write(() => this.storePassword(personId, hash, session));
  }

  /**
   * Allow a few failures per key, then refuse until the window ends. Refused attempts don't extend
   * the window, and sign-in keys include the address, so nobody can lock someone else out for good.
   * Attempts count before they are checked, so sending many at once doesn't get around it.
   */
  private async limited<T>(key: string, check: () => Promise<T>): Promise<T> {
    const now = this.now();
    if (this.failures.size >= 10_000) {
      for (const [k, f] of this.failures) if (f.until <= now) this.failures.delete(k);
      if (this.failures.size >= 10_000) this.failures.delete(this.failures.keys().next().value!);
    }
    let f = this.failures.get(key);
    if (!f || f.until <= now) this.failures.set(key, (f = { count: 0, until: now + FAILURE_WINDOW }));
    if (f.count >= MAX_FAILURES) throw new HttpError(429, "too_many_attempts", `too many failed attempts; try again in ${Math.ceil((f.until - now) / MINUTE)} min`);
    f.count++;
    const result = await check();
    if (result) this.failures.delete(key);
    return result;
  }

  // ── Sessions ───────────────────────────────────────────────────────────────

  async createSession(personId: string): Promise<string> {
    const id = secret();
    await this.write(() => {
      this.db.query("DELETE FROM auth_sessions WHERE expires_at <= ?").run(this.now());
      this.db.query("INSERT INTO auth_sessions (hash, person_id, expires_at) VALUES (?, ?, ?)").run(sha256(id), personId, this.now() + SESSION_DAYS * DAY);
    });
    return id;
  }

  /** The person a session belongs to. The caller checks that they are still active. */
  sessionPerson(id: string): string | undefined {
    return (this.db.query("SELECT person_id AS id FROM auth_sessions WHERE hash = ? AND expires_at > ?").get(sha256(id), this.now()) as { id: string } | null)?.id;
  }

  async endSession(id: string) {
    await this.write(() => this.db.query("DELETE FROM auth_sessions WHERE hash = ?").run(sha256(id)));
  }

  // ── One-time links ─────────────────────────────────────────────────────────

  /** A code for `#/join/<code>`. It replaces any earlier one for this person. Only a reset is for someone who has a password. */
  createInvite(personId: string, { reset = false } = {}): Promise<string> {
    const code = secret();
    return this.write(() => {
      if (!reset && this.passwordHash(personId)) throw new HttpError(409, "conflict", "they have already joined");
      this.db.query("DELETE FROM auth_invites WHERE person_id = ? OR expires_at <= ?").run(personId, this.now());
      this.db.query("INSERT INTO auth_invites (hash, person_id, expires_at) VALUES (?, ?, ?)").run(sha256(code), personId, this.now() + INVITE_DAYS * DAY);
      return code;
    });
  }

  /** The person a link is for, if it still works. */
  invitedPerson(code: string): string | undefined {
    return (this.db.query("SELECT person_id AS id FROM auth_invites WHERE hash = ? AND expires_at > ?").get(sha256(code), this.now()) as { id: string } | null)?.id;
  }

  /** Use up a link and set the password. False if the link was used or expired in the meantime. */
  join(code: string, hash: string): Promise<boolean> {
    return this.write(() => {
      const personId = this.invitedPerson(code);
      if (!personId) return false;
      this.storePassword(personId, hash); // also deletes the link
      return true;
    });
  }

  // ── Tokens ─────────────────────────────────────────────────────────────────

  /** Create a token. The token itself is only ever returned here. Agent and delegate tokens belong to the workspace, not a person. */
  async createToken(kind: TokenKind, name: string, personId: string | null): Promise<{ id: string; token: string }> {
    const id = `tok_${randomBytes(8).toString("hex")}`;
    const token = `arsenale_${kind}_${secret()}`;
    await this.write(() =>
      this.db
        .query("INSERT INTO auth_tokens (id, hash, kind, name, person_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, sha256(token), kind, name, kind === "personal" ? personId : null, this.now()),
    );
    return { id, token };
  }

  /** The workspace's tokens, and this person's own. */
  listTokens(personId: string): TokenInfo[] {
    const rows = this.db
      .query("SELECT id, kind, name, created_at AS created, last_used_at AS used FROM auth_tokens WHERE kind IN ('agent', 'delegate') OR person_id = ? ORDER BY created_at DESC, id")
      .all(personId) as { id: string; kind: TokenKind; name: string; created: number; used: number | null }[];
    return rows.map((r) => ({ id: r.id, kind: r.kind, name: r.name, createdAt: new Date(r.created).toISOString(), lastUsedAt: r.used ? new Date(r.used).toISOString() : null }));
  }

  /** Revoke a token the person can see. */
  async revokeToken(id: string, personId: string) {
    const done = await this.write(() => this.db.query("DELETE FROM auth_tokens WHERE id = ? AND (kind IN ('agent', 'delegate') OR person_id = ?)").run(id, personId).changes);
    if (!done) throw new HttpError(404, "not_found", "no such token");
  }

  private findToken = (token: string) =>
    this.db.query("SELECT id, kind, person_id AS personId, last_used_at AS used FROM auth_tokens WHERE hash = ?").get(sha256(token)) as TokenRow | null;

  /** Who a token speaks for. The caller checks that the person is still active. */
  tokenCaller(token: string): Caller | undefined {
    const row = this.findToken(token);
    if (!row) return undefined;
    if (!row.used || row.used < this.now() - MINUTE) {
      // Only for display, so to the minute is enough, and a failure doesn't matter.
      this.write(() => this.db.query("UPDATE auth_tokens SET last_used_at = ? WHERE id = ?").run(this.now(), row.id)).catch(() => {});
    }
    if (row.kind === "agent" || row.kind === "delegate") return { kind: row.kind };
    return row.personId ? { kind: "personal", personId: row.personId } : undefined;
  }

  /**
   * A token `bun agents` on this machine uses, for its agents or for delegates, in a file only this user can read. Created once:
   * if it was revoked, it stays revoked until someone deletes the file. Returns what to log, if anything.
   */
  async ensureTokenFile(path: string, kind: "agent" | "delegate" = "agent"): Promise<string | undefined> {
    if (existsSync(path)) {
      const row = this.findToken(readFileSync(path, "utf8").trim());
      return row?.kind === kind ? undefined : `the ${kind} token in ${path} is not valid here (revoked?). Delete the file and restart to get a new one`;
    }
    const { id, token } = await this.createToken(kind, kind === "agent" ? "Agents on the server machine" : "Delegates on the server machine", null);
    try {
      writeFileSync(path, `${token}\n`, { mode: 0o600, flag: "wx" });
    } catch (e) {
      await this.write(() => this.db.query("DELETE FROM auth_tokens WHERE id = ?").run(id));
      throw e;
    }
    return `wrote a token for the ${kind === "agent" ? "agents" : "delegates"} to ${path}`;
  }

  close() {
    this.db.close();
  }
}

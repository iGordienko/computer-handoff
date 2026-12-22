// Author: Igor Gordienko
// The durable side of a session: one record per session, written only by compare-and-swap on its `version`, plus a ledger of command outcomes.
// A snapshot of the environment never holds any of this. If it did, restoring an old snapshot would bring back an old owner, a revoked right and
// a spent sequence number (PROTOCOL.md: an incompatible pair is refused, a revoked right does not come back).
// The interface is async so a real store (SQLite owned by the cell core, or a remote one) fits without a change; the in-memory one below is the reference.
import type { RejectReason, SessionState } from "./contract.ts";
import type { EnvironmentRequirements } from "./descriptor.ts";
import { INITIAL_INPUT, type InputState } from "./ownership.ts";

export interface SessionRecord {
  tenantId: string;
  sessionId: string;
  profileId: string;
  state: SessionState;
  /** Raised on every (re)start of the environment; separates the incarnations of one session. */
  epoch: number;
  input: InputState;
  /** The environment's own reference to the sleeping state, set while `suspended`. */
  snapshotRef: string | null;
  /** Why the session is in `suspended` or `failed` when that is not the person's choice. */
  note: string | null;
  /**
   * The requirements the session was OPENED with, kept so every later start of an environment for it (resume, a fresh reopen) is checked against the
   * same guarantees, not only the first one. Null = the person asked for none. "unknown" = nobody can say what it was opened with (a row written by a
   * build that did not keep it): it is neither free nor strict, and a start for it needs the requirements stated first (`resume`).
   */
  requires: EnvironmentRequirements | null | "unknown";
  version: number;
}

export type ProfileClaim = "claimed" | "held" | "in_use";

export type LedgerState = "accepted" | "applied" | "unknown" | "absent";

export interface LedgerEntry {
  /** See `ledgerKey`. */
  key: string;
  clientId: string;
  generation: number;
  seq: number;
  summary: string;
  /** Keyed digest of the whole action (see `actionDigest`): two different inputs of equal size are told apart without keeping the input. */
  digest: string;
  state: LedgerState;
  /** Why a command that was not applied was not. */
  reason: RejectReason | null;
  eventSeq: number | null;
  at: number;
}

/** Scoped by sender: one client can never collide with, read or block another's command of the same generation and sequence. */
export function ledgerKey(clientId: string, generation: number, seq: number): string {
  return `${clientId}\u0000${generation}:${seq}`;
}

export interface SessionStore {
  create(rec: Omit<SessionRecord, "version">): Promise<boolean>;
  get(tenantId: string, sessionId: string): Promise<SessionRecord | null>;
  /** Writes `next` only when the stored version is `expectedVersion`; null on a conflict. The one place two writers are told apart. */
  update(tenantId: string, sessionId: string, expectedVersion: number, next: Omit<SessionRecord, "version">): Promise<SessionRecord | null>;
  list(): Promise<SessionRecord[]>;
  putLedger(tenantId: string, sessionId: string, entry: LedgerEntry): Promise<void>;
  /**
   * Writes `entry` only while the stored entry is still in state `from`; false when it was settled by someone else meanwhile. A late writer (an executor
   * that came back after `recover()` closed its command) must not overwrite what the host and the sender have since agreed on (round-9 review H1).
   */
  settleLedger(tenantId: string, sessionId: string, entry: LedgerEntry, from: LedgerState): Promise<boolean>;
  /** Atomic insert-if-absent, the single point where a retried or concurrent duplicate is told from the first. Returns the existing entry, or null when this one was stored. */
  claimLedger(tenantId: string, sessionId: string, entry: LedgerEntry): Promise<LedgerEntry | null>;
  deleteLedger(tenantId: string, sessionId: string, key: string): Promise<void>;
  getLedger(tenantId: string, sessionId: string, key: string): Promise<LedgerEntry | null>;
  listLedger(tenantId: string, sessionId: string, state?: LedgerState): Promise<LedgerEntry[]>;
  /**
   * One running session per profile: a profile admits a single writer. `claimed` = taken now, `held` = it was already this session's,
   * `in_use` = another session holds it. The caller releases only what it newly claimed (review defect 6).
   */
  claimProfile(tenantId: string, profileId: string, sessionId: string): Promise<ProfileClaim>;
  releaseProfile(tenantId: string, profileId: string, sessionId: string): Promise<void>;
}

const k = (tenantId: string, sessionId: string): string => `${tenantId}\u0000${sessionId}`;

export interface MemoryStoreOptions {
  /**
   * Applied entries kept per session. Nature: memory. Older ones are dropped, never an `accepted` or `unknown` one; a dropped key stays refused
   * because the sequence number of the record has moved past it (`stale_sequence`), so the bound cannot cause a second effect.
   */
  ledgerLimit?: number;
}

export class MemorySessionStore implements SessionStore {
  private recs = new Map<string, SessionRecord>();
  private ledgers = new Map<string, Map<string, LedgerEntry>>();
  private profiles = new Map<string, string>();
  private readonly ledgerLimit: number;

  constructor(opts: MemoryStoreOptions = {}) {
    this.ledgerLimit = opts.ledgerLimit ?? 4096;
  }

  async create(rec: Omit<SessionRecord, "version">): Promise<boolean> {
    const key = k(rec.tenantId, rec.sessionId);
    if (this.recs.has(key)) return false;
    this.recs.set(key, structuredClone({ ...rec, version: 1 }));
    return true;
  }

  async get(tenantId: string, sessionId: string): Promise<SessionRecord | null> {
    const r = this.recs.get(k(tenantId, sessionId));
    return r ? structuredClone(r) : null;
  }

  async update(tenantId: string, sessionId: string, expectedVersion: number, next: Omit<SessionRecord, "version">): Promise<SessionRecord | null> {
    const key = k(tenantId, sessionId);
    const cur = this.recs.get(key);
    if (!cur || cur.version !== expectedVersion) return null;
    const written: SessionRecord = structuredClone({ ...next, tenantId, sessionId, version: cur.version + 1 });
    this.recs.set(key, written);
    return structuredClone(written);
  }

  async list(): Promise<SessionRecord[]> {
    return [...this.recs.values()].map((r) => structuredClone(r));
  }

  async putLedger(tenantId: string, sessionId: string, entry: LedgerEntry): Promise<void> {
    this.putLedgerSync(tenantId, sessionId, entry);
  }

  private putLedgerSync(tenantId: string, sessionId: string, entry: LedgerEntry): void {
    const key = k(tenantId, sessionId);
    const m = this.ledgers.get(key) ?? new Map<string, LedgerEntry>();
    this.ledgers.set(key, m);
    m.delete(entry.key); // re-insert so Map order is the order of last write
    m.set(entry.key, structuredClone(entry));
    if (m.size > this.ledgerLimit) {
      for (const [id, e] of m) {
        if (m.size <= this.ledgerLimit) break;
        if (e.state === "applied" || e.state === "absent") m.delete(id);
      }
    }
  }

  async settleLedger(tenantId: string, sessionId: string, entry: LedgerEntry, from: LedgerState): Promise<boolean> {
    // One synchronous step, like the claim: the look and the write have no `await` between them.
    if (this.ledgers.get(k(tenantId, sessionId))?.get(entry.key)?.state !== from) return false;
    this.putLedgerSync(tenantId, sessionId, entry);
    return true;
  }

  async claimLedger(tenantId: string, sessionId: string, entry: LedgerEntry): Promise<LedgerEntry | null> {
    // One synchronous step: no `await` between the look and the write, so two concurrent claims of one key cannot both see it free (review defect 2).
    const m = this.ledgers.get(k(tenantId, sessionId));
    const existing = m?.get(entry.key);
    if (existing) return structuredClone(existing);
    this.putLedgerSync(tenantId, sessionId, entry);
    return null;
  }

  async deleteLedger(tenantId: string, sessionId: string, key: string): Promise<void> {
    this.ledgers.get(k(tenantId, sessionId))?.delete(key);
  }

  async getLedger(tenantId: string, sessionId: string, key: string): Promise<LedgerEntry | null> {
    const e = this.ledgers.get(k(tenantId, sessionId))?.get(key);
    return e ? structuredClone(e) : null;
  }

  async listLedger(tenantId: string, sessionId: string, state?: LedgerState): Promise<LedgerEntry[]> {
    const m = this.ledgers.get(k(tenantId, sessionId));
    return [...(m?.values() ?? [])].filter((e) => !state || e.state === state).map((e) => structuredClone(e));
  }

  async claimProfile(tenantId: string, profileId: string, sessionId: string): Promise<ProfileClaim> {
    const key = k(tenantId, profileId);
    const holder = this.profiles.get(key);
    if (holder === sessionId) return "held";
    if (holder) return "in_use";
    this.profiles.set(key, sessionId);
    return "claimed";
  }

  async releaseProfile(tenantId: string, profileId: string, sessionId: string): Promise<void> {
    const key = k(tenantId, profileId);
    if (this.profiles.get(key) === sessionId) this.profiles.delete(key);
  }
}

export function newRecord(tenantId: string, sessionId: string, profileId: string, requires: EnvironmentRequirements | null = null): Omit<SessionRecord, "version"> {
  return { tenantId, sessionId, profileId, state: "starting", epoch: 0, input: INITIAL_INPUT, snapshotRef: null, note: null, requires: requires === null ? null : structuredClone(requires) };
}

// Author: Igor Gordienko
// Who may write input to a session, as a pure state machine with an injected clock. Every change of owner raises `generation`; a command
// carries the generation it was made under, so a late command of a previous owner is refused instead of being applied by chance
// (PROTOCOL.md; the fencing-token pattern: the check is repeated by the environment, because a check followed by a delay is not a guard).
//
// Rules and why:
//  - A person always wins: a human acquiring over an agent takes the session at once. The agent may not take it back; the person hands it back.
//    Alternative rejected: arbitration by timing or by "who asked first" — it makes a person's click lose to a scripted one.
//  - A vanished owner does not hold the session for ever: its lease lapses (`leaseMs`, nature: guard against a closed tab blocking the person).
//    The lease follows the owner's own heartbeat, not the viewer: closing the live view never takes the task away from the agent.
//  - A revoked client stays revoked through a restore: the set lives in the session record, not in a snapshot (see host.ts).
import type { Capability, Owner, OwnerChangeCause, OwnerKind, RejectReason } from "./contract.ts";

export interface InputState {
  generation: number;
  owner: Owner | null;
  /** Null when there is no owner. */
  leaseUntil: number | null;
  /** Clients whose right to write was withdrawn by the platform. Never shrinks by a restore. */
  revoked: readonly string[];
  /** Capabilities the platform withdrew from one client (consent narrowed, not taken back whole). Lives in the record, never in a snapshot. */
  restricted?: Readonly<Record<string, readonly Capability[]>>;
  /** The highest command sequence accepted under `generation`; restarts at 0 with each generation. */
  lastSeq: number;
}

export const INITIAL_INPUT: InputState = { generation: 0, owner: null, leaseUntil: null, revoked: [], lastSeq: 0 };

export interface Change {
  generation: number;
  owner: Owner | null;
  cause: OwnerChangeCause;
}

export type Transition = { ok: true; input: InputState; changes: Change[] } | { ok: false; reason: RejectReason; input: InputState; changes: Change[] };

function bump(s: InputState, owner: Owner | null, now: number, leaseMs: number, cause: OwnerChangeCause): { input: InputState; change: Change } {
  const input: InputState = { ...s, generation: s.generation + 1, owner, leaseUntil: owner ? now + leaseMs : null, lastSeq: 0 };
  return { input, change: { generation: input.generation, owner, cause } };
}

/** Frees a lapsed lease. Called first by every operation, so a lapse is noticed by whoever comes next, with no timer. */
export function lapse(s: InputState, now: number, leaseMs: number): Transition {
  if (!s.owner || s.leaseUntil === null || now < s.leaseUntil) return { ok: true, input: s, changes: [] };
  const { input, change } = bump(s, null, now, leaseMs, "lease_lapsed");
  return { ok: true, input, changes: [change] };
}

function andThen(first: Transition, next: (s: InputState) => Transition): Transition {
  if (!first.ok) return first;
  const second = next(first.input);
  return { ...second, changes: [...first.changes, ...second.changes] } as Transition;
}

export function acquire(s: InputState, who: { kind: OwnerKind; clientId: string }, now: number, leaseMs: number): Transition {
  return andThen(lapse(s, now, leaseMs), (cur) => {
    if (cur.revoked.includes(who.clientId)) return { ok: false, reason: "revoked", input: cur, changes: [] };
    const owner: Owner = { kind: who.kind, clientId: who.clientId };
    if (!cur.owner) {
      const { input, change } = bump(cur, owner, now, leaseMs, "acquired");
      return { ok: true, input, changes: [change] };
    }
    if (cur.owner.clientId === who.clientId && cur.owner.kind === who.kind) {
      // Same owner asking again: the same grant, a fresh lease. No new generation, so its commands in flight stay valid.
      return { ok: true, input: { ...cur, leaseUntil: now + leaseMs }, changes: [] };
    }
    if (who.kind === "human" && cur.owner.kind === "agent") {
      const { input, change } = bump(cur, owner, now, leaseMs, "human_takeover");
      return { ok: true, input, changes: [change] };
    }
    return { ok: false, reason: cur.owner.kind === "human" ? "held_by_human" : "held_by_other", input: cur, changes: [] };
  });
}

function isOwner(cur: InputState, clientId: string, generation: number): RejectReason | null {
  if (generation < cur.generation) return "stale_generation";
  if (generation > cur.generation) return "future_generation";
  return cur.owner?.clientId === clientId ? null : "not_owner";
}

export function renew(s: InputState, clientId: string, generation: number, now: number, leaseMs: number): Transition {
  return andThen(lapse(s, now, leaseMs), (cur) => {
    const bad = isOwner(cur, clientId, generation);
    return bad ? { ok: false, reason: bad, input: cur, changes: [] } : { ok: true, input: { ...cur, leaseUntil: now + leaseMs }, changes: [] };
  });
}

export function release(s: InputState, clientId: string, generation: number, now: number, leaseMs: number): Transition {
  return andThen(lapse(s, now, leaseMs), (cur) => {
    const bad = isOwner(cur, clientId, generation);
    if (bad) return { ok: false, reason: bad, input: cur, changes: [] };
    const { input, change } = bump(cur, null, now, leaseMs, "released");
    return { ok: true, input, changes: [change] };
  });
}

/** The current owner gives the session to another client in one step, so no moment exists in which both or neither can write. */
export function transfer(s: InputState, from: { clientId: string; generation: number }, to: { kind: OwnerKind; clientId: string }, now: number, leaseMs: number): Transition {
  return andThen(lapse(s, now, leaseMs), (cur) => {
    const bad = isOwner(cur, from.clientId, from.generation);
    if (bad) return { ok: false, reason: bad, input: cur, changes: [] };
    if (cur.revoked.includes(to.clientId)) return { ok: false, reason: "revoked", input: cur, changes: [] };
    const { input, change } = bump(cur, { kind: to.kind, clientId: to.clientId }, now, leaseMs, "transferred");
    return { ok: true, input, changes: [change] };
  });
}

/** The platform withdraws a client's right (a consent taken back). The right does not return by a later restore or reconnect. */
export function revokeClient(s: InputState, clientId: string, now: number, leaseMs: number): Transition {
  return andThen(lapse(s, now, leaseMs), (cur) => {
    const revoked = cur.revoked.includes(clientId) ? cur.revoked : [...cur.revoked, clientId];
    if (cur.owner?.clientId !== clientId) return { ok: true, input: { ...cur, revoked }, changes: [] };
    const { input, change } = bump({ ...cur, revoked }, null, now, leaseMs, "revoked");
    return { ok: true, input, changes: [change] };
  });
}

/** Sleep, stop and restore all end every grant: nobody types into a sleeping session, and a restored one starts with no owner at a newer generation. */
export function reset(s: InputState, cause: "suspended" | "stopped" | "restored", now: number, leaseMs: number): Transition {
  const { input, change } = bump(s, null, now, leaseMs, cause);
  return { ok: true, input, changes: [change] };
}

/** The ownership check of one command. Sequence and replay are the host's business; this says only whether the sender holds the pen. */
export function checkWriter(s: InputState, clientId: string, generation: number): RejectReason | null {
  return isOwner(s, clientId, generation);
}

/** Withdraw (or, with an empty list, restore) capabilities of one client. Does not touch ownership: a client that may not use the clipboard may still type. */
export function restrictClient(s: InputState, clientId: string, deny: readonly Capability[]): InputState {
  const restricted = { ...(s.restricted ?? {}) };
  if (deny.length === 0) delete restricted[clientId];
  else restricted[clientId] = [...new Set(deny)];
  return { ...s, restricted };
}

export function isRestricted(s: InputState, clientId: string, cap: Capability): boolean {
  return s.restricted?.[clientId]?.includes(cap) ?? false;
}

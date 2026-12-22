// Author: Igor Gordienko
// The session host: joins the durable record, the input arbiter, the event log and an environment adapter into the behaviour a client sees.
// It holds no state that matters after a restart except the event log and the list of attached clients; both are rebuilt by the clients
// attaching again, which is exactly the reconnect path (PROTOCOL.md : state outlives code).
//
// Each step of a command, and why in this order:
//  1. replay lookup first — a client that lost the answer may ask again; it gets the recorded outcome, never a second effect;
//  2. capability — an environment lacking it refuses explicitly;
//  3. one compare-and-swap on the record accepts the command: it proves the generation was still current and moves the sequence forward in the
//     same write, so an ownership change and a command cannot both win;
//  4. ledger `accepted`, then the environment applies the command under the fence of the generation it was accepted under;
//  5. the outcome is recorded. A throw from the environment leaves `unknown`: the SDK never repeats an input whose effect it cannot see —
//     a repeated click or Enter is a second external effect (PROTOCOL.md).
import type { Capability, CommandEnvelope, CommandResult, Continuity, Owner, OwnerKind, RejectReason, SessionEventBody, SessionState, VersionRange, ContractVersion } from "./contract.ts";
import { CONTRACT_VERSION, describeAction, negotiateVersion, requiredCapability } from "./contract.ts";
import type { EnvironmentAdapter } from "./adapter.ts";
import { unmetRequirements, type EnvironmentDescriptor, type EnvironmentRequirements } from "./descriptor.ts";
import { EventLog, type Replay } from "./events.ts";
import * as own from "./ownership.ts";
import { createHmac } from "node:crypto";
import { ledgerKey, newRecord, type LedgerEntry, type SessionRecord, type SessionStore } from "./store.ts";

export interface HostOptions {
  store: SessionStore;
  adapter: EnvironmentAdapter;
  now?: () => number;
  /**
   * How long an owner's grant lives without its heartbeat. Nature: guard against a vanished owner (a closed tab, a dead agent process) blocking
   * the person for ever; it is not a limit on how long work may take — any command or `renewInput` extends it.
   */
  leaseMs?: number;
  /** Events kept per session for catching up. Nature: memory; a dropped range is reported as a gap. */
  maxEvents?: number;
  versions?: VersionRange;
  newId?: () => string;
  /**
   * Secret that keys the digest of each command (`actionDigest`). The ledger keeps the digest instead of the input so that the same key with
   * different content is refused without keeping what was typed (a password) and without a bare hash a short secret could be brute-forced from.
   * Default: random per host, so after a restart a replay of an old key is refused as `duplicate_conflict` (safe direction); a durable
   * deployment passes a stable key from its vault to keep replays answerable across restarts.
   */
  digestKey?: string;
  /**
   * Take an agent's command only with an `observation`. Without it the reference protects only a client that chooses to send it. A person's input
   * is not affected: it follows a live view. Needs an environment with the `observation` capability. Default off.
   */
  requireObservation?: boolean;
}

export interface SessionView {
  state: SessionState;
  epoch: number;
  generation: number;
  owner: Owner | null;
  capabilities: Capability[];
  headSeq: number;
  note: string | null;
  /** What the environment really is (isolation, where the data lives, what survives an update): the same shape for every kind. */
  environment: EnvironmentDescriptor;
}

export type AttachResult =
  | { ok: true; version: ContractVersion; logId: string; state: SessionView; replay: Replay; frameDemand: boolean }
  | { ok: false; reason: RejectReason };

export type Failure = { ok: false; reason: RejectReason; detail?: string };
export type Granted = { ok: true; generation: number; owner: Owner | null };

interface Runtime {
  log: EventLog;
  clients: Map<string, { version: ContractVersion; viewing: boolean }>;
  frameDemand: boolean;
  /**
   * The fence this process has seen the environment complete, and the one it is waiting on (round-10 review B1). Problem: a repeated `acquireInput` by the
   * same new owner found «no change» and returned its grant while the first call's `adapter.fence` was still running, so the second call's commands
   * could start before the old owner's input was ended. Premise: a grant is a promise that the old holder can no longer write; whoever returns one
   * must have seen the fence of exactly that (epoch, generation) finish, on this call or on another one it waits for. Not kept: a failed fence is
   * forgotten, so the next call tries again.
   */
  fenced: { epoch: number; generation: number } | null;
  fencing: { key: string; done: Promise<void> } | null;
  /**
   * `owner_changed` events whose fence has not completed yet, each with the (epoch, generation) it waits for (round-11 review B2). Problem: a call that
   * found an OLDER pair already confirmed emptied the whole queue, so `owner_changed(G+1)` reached the clients while the fence of G+1 was still running
   * and the old holder could still write. Premise: an event is a statement that its fence is up; it goes out only when a fence at or above its own pair
   * has completed. A newer fence completing releases the older events too (it includes them); an older one releases nothing newer.
   */
  unpublished: { epoch: number; generation: number; version: number; body: SessionEventBody }[];
  /**
   * The record version of the last ownership event this process published (round-12 review H2). Problem: two transitions of ownership commit in one
   * order, but their callers resume in any order, so the event of the first could be queued after the second had been published and a client replaying
   * the log ended with the first owner while the store held the second. Premise: the record version is the commit order, and an ownership event states
   * the owner at ITS version; an event older than one already published is superseded by it, and the log's last owner stays the stored one. Rejected:
   * serialising the whole transition (it would hold every ownership call behind a fence that waits for a stalled executor).
   */
  ownerVersion: number;
  /**
   * The tail of the session's lifecycle operations (suspend, resume, stop), which run one at a time (round-13 review B2). Problem: two `resume` calls both
   * read `suspended`, the second one reached `adapter.restore` after the first had finished and after the new owner's handover, and the restore put
   * the OLD snapshot's fence back under an input that was already confirmed to the new owner. Premise: a lifecycle step reads the state, changes the
   * environment and writes the state as one unit; two interleaved units can each be correct and still undo each other. Rejected: a compare-and-swap on the
   * record alone (the environment is changed before the record is written, so the loser has already acted) and a monotone floor in each adapter alone (every
   * adapter would have to get it right; the host is the one place that sees the order).
   */
  lifecycle: Promise<unknown>;
  /** The last settlement of each ledger key, so that two successful transitions of one command publish in the order they were made (round-11 review H2). */
  settling: Map<string, Promise<unknown>>;
}

type Op = (rec: SessionRecord, now: number) => own.Transition & { patch?: Partial<Omit<SessionRecord, "version">> };

export const DEFAULT_LEASE_MS = 30_000;
export const DEFAULT_MAX_EVENTS = 1024;

export class ComputerHost {
  private readonly store: SessionStore;
  private readonly adapter: EnvironmentAdapter;
  private readonly now: () => number;
  private readonly leaseMs: number;
  private readonly maxEvents: number;
  private readonly versions: VersionRange;
  private readonly newId: () => string;
  private readonly digestKey: string;
  private readonly requireObservation: boolean;
  private runtimes = new Map<string, Runtime>();

  constructor(o: HostOptions) {
    this.store = o.store;
    this.adapter = o.adapter;
    this.now = o.now ?? Date.now;
    this.leaseMs = o.leaseMs ?? DEFAULT_LEASE_MS;
    this.maxEvents = o.maxEvents ?? DEFAULT_MAX_EVENTS;
    this.versions = o.versions ?? { min: { major: CONTRACT_VERSION.major, minor: 0 }, max: CONTRACT_VERSION };
    this.newId = o.newId ?? (() => crypto.randomUUID());
    this.digestKey = o.digestKey ?? crypto.randomUUID();
    this.requireObservation = o.requireObservation ?? false;
    if (this.requireObservation && !(o.adapter.capabilities().has("observation") && o.adapter.observe)) throw new Error("requireObservation: the environment issues no observations");
    // Required, not optional (round-10 review H4). Problem: a store written before `settleLedger` existed let a late answer overwrite a closed entry
    // without anything failing, so the defect came back silently. Premise: the conditional write is the only thing that makes «closed means closed»
    // true, so a store without it is refused at construction, with the reason, instead of being trusted.
    if (typeof o.store.settleLedger !== "function") throw new Error("SessionStore.settleLedger is required: closing a command needs a conditional write");
  }

  // ---- lifecycle ---------------------------------------------------------------------------------------------------------------------------

  /**
   * Open a session. `requires` is checked against the adapter's own description BEFORE anything is claimed or started: a mismatch is refused with
   * the fields named and nothing is substituted (no automatic downgrade of isolation).
   */
  async create(req: { tenantId: string; sessionId: string; profileId: string; requires?: EnvironmentRequirements }): Promise<{ ok: true; view: SessionView } | Failure> {
    const { tenantId, sessionId, profileId } = req;
    const gaps = unmetRequirements(this.adapter.descriptor(), req.requires);
    if (gaps.length) return { ok: false, reason: "requirements_unmet", detail: gaps.map((g) => `${g.field}: needs ${g.required}, has ${g.actual}`).join("; ") };
    const claim = await this.store.claimProfile(tenantId, profileId, sessionId);
    if (claim === "in_use") return { ok: false, reason: "profile_in_use" };
    // Release only what THIS call took: when the session already exists the claim is its own and must stay (defect 6).
    const releaseIfNew = () => (claim === "claimed" ? this.store.releaseProfile(tenantId, profileId, sessionId) : Promise.resolve());
    if (!(await this.store.create(newRecord(tenantId, sessionId, profileId, req.requires === undefined ? null : req.requires)))) {
      await releaseIfNew();
      return { ok: false, reason: "session_exists" };
    }
    const starting = (await this.store.get(tenantId, sessionId))!;
    try {
      await this.adapter.start({ tenantId, sessionId, profileId, epoch: 1 });
    } catch (e) {
      await this.store.update(tenantId, sessionId, starting.version, { ...strip(starting), state: "failed", note: `start failed: ${msg(e)}` });
      await this.store.releaseProfile(tenantId, profileId, sessionId);
      return { ok: false, reason: "action_failed", detail: "start failed" };
    }
    const running = await this.store.update(tenantId, sessionId, starting.version, { ...strip(starting), state: "running", epoch: 1 });
    if (!running) return { ok: false, reason: "busy" };
    await this.restateFrameDemand(tenantId, sessionId);
    this.emit(tenantId, sessionId, { type: "state", state: "running", epoch: 1, continuity: "reopened" });
    return { ok: true, view: this.view(running, this.rt(tenantId, sessionId)) };
  }

  /**
   * Sleep a session. The environment is asked to save itself while the record says `suspending`; ONE conditional write then sets `suspended`
   * and the snapshot reference together, so no reader sees a suspended session without the reference to wake it from, and a lost write is
   * reported, not ignored (defect 3).
   */
  suspend(tenantId: string, sessionId: string): Promise<{ ok: true } | Failure> {
    return this.lifecycleStep(tenantId, sessionId, () => this.suspendNow(tenantId, sessionId));
  }

  private async suspendNow(tenantId: string, sessionId: string): Promise<{ ok: true } | Failure> {
    // The version of the record THIS call wrote, when it wrote one (round-15 review H1): a `busy` answer is also what a call that lost every
    // compare-and-swap gets, and then the `suspending` a reader finds is another host's, which must not be undone.
    const wrote: { version: number | null } = { version: null };
    const m = await this.mutate(
      tenantId,
      sessionId,
      (rec, now) => (rec.state !== "running" ? failT(rec, "session_not_running") : { ...own.reset(rec.input, "suspended", now, this.leaseMs), patch: { state: "suspending" } }),
      false,
      (version) => { wrote.version = version; },
    );
    if (!m.ok) {
      // The record may already say `suspending` (the change was committed and only its fence failed, so the answer is `busy`). Nothing was saved and nothing
      // will be asked of the environment, so the transition is undone here (round-14 review H1): left as it is, `suspend` and `resume` both refuse a session
      // in that state and only `recover()` could move it, and that would then claim a snapshot that was never made. The generation is not lowered and the old
      // owner is not given back: the session returns to `running` with the owner the commit left, which is none. Only the record this call wrote is undone,
      // by one compare-and-swap on its exact version: a record that moved since belongs to whoever moved it, and then it stays for `recover()`.
      if (m.reason === "busy" && wrote.version !== null && !(await this.undoSuspending(tenantId, sessionId, wrote.version))) {
        return { ok: false, reason: "busy", detail: "the suspend did not start and the record could not be put back; the session stays in `suspending` until recover()" };
      }
      return m;
    }
    const ref = { tenantId, sessionId };
    const saved = await this.adapter.suspend(ref).catch(() => null);
    for (let i = 0; i < 6; i++) {
      const cur = await this.store.get(tenantId, sessionId);
      if (!cur) return { ok: false, reason: "unknown_session" };
      if (cur.state !== "suspending") return { ok: false, reason: "busy", detail: `state moved to ${cur.state} during suspend` };
      const next = saved ? { ...strip(cur), state: "suspended" as const, snapshotRef: saved.snapshotRef } : { ...strip(cur), state: "running" as const, note: "suspend unavailable" };
      if (!(await this.store.update(tenantId, sessionId, cur.version, next))) continue;
      if (!saved) {
        // The environment cannot sleep (or failed to): the session goes on running. Its grants were ended, which only costs the owner an acquire.
        this.emit(tenantId, sessionId, { type: "state", state: "running", epoch: cur.epoch });
        return { ok: false, reason: "unsupported", detail: "suspend" };
      }
      this.emit(tenantId, sessionId, { type: "state", state: "suspended", epoch: cur.epoch });
      return { ok: true };
    }
    return { ok: false, reason: "busy", detail: "the record kept changing; the session stays in `suspending` until recover()" };
  }

  /**
   * Puts the `suspending` record THIS call wrote (exact version) back to `running`. True when the record is no longer this call's to undo or was put back;
   * false when the write that would undo it kept losing. Motivation: a version that moved is another writer's decision, and undoing it would cancel
   * a suspend that is really in progress on another host (the lifecycle queue is per host object, so it cannot order two hosts).
   */
  private async undoSuspending(tenantId: string, sessionId: string, wrote: number): Promise<boolean> {
    const cur = await this.store.get(tenantId, sessionId);
    if (!cur || cur.state !== "suspending") return true;
    if (cur.version !== wrote) return false;
    if (!(await this.store.update(tenantId, sessionId, cur.version, { ...strip(cur), state: "running" as const, note: "suspend did not start" }))) return false;
    this.emit(tenantId, sessionId, { type: "state", state: "running", epoch: cur.epoch });
    return true;
  }

  /**
   * Wake a sleeping session. A snapshot the environment refuses is reported; only with `allowFresh` is the application opened again from its profile.
   * A record whose requirements are unknown (written by an older build) is woken only when the caller states them: `requires` (checked against the
   * adapter, then recorded) or `unconstrained: true` (an explicit statement that none apply, recorded as such). For a known record both are ignored:
   * what the session was opened with is not renegotiated at wake-up.
   */
  resume(tenantId: string, sessionId: string, opts: { allowFresh?: boolean; requires?: EnvironmentRequirements; unconstrained?: boolean } = {}): Promise<{ ok: true; continuity: Continuity } | Failure> {
    return this.lifecycleStep(tenantId, sessionId, () => this.resumeNow(tenantId, sessionId, opts));
  }

  private async resumeNow(tenantId: string, sessionId: string, opts: { allowFresh?: boolean; requires?: EnvironmentRequirements; unconstrained?: boolean }): Promise<{ ok: true; continuity: Continuity } | Failure> {
    const rec = await this.store.get(tenantId, sessionId);
    if (!rec) return { ok: false, reason: "unknown_session" };
    if (rec.state !== "suspended") return { ok: false, reason: "session_not_running", detail: "not suspended" };
    // The guarantees the session was opened with bind every later start of an environment for it, the fallback `start` included: the adapter may
    // have been replaced since. Refused BEFORE restore or start, so the record, the snapshot reference, the rights and the profile claim stay as
    // they were and a compatible adapter can wake the session later. «Reopen fresh» permits losing memory, never weaker guarantees.
    // Absence of a record is not permission: unknown requirements are never read as «none».
    let bound: EnvironmentRequirements | null;
    let toCheck: EnvironmentRequirements | undefined; // a stated `null` stays here, so it is judged malformed instead of read as «none»
    if (rec.requires === "unknown") {
      if (opts.requires !== undefined && opts.unconstrained) return { ok: false, reason: "requirements_unmet", detail: "requires: give either requirements or `unconstrained`, not both" };
      if (opts.requires === undefined && opts.unconstrained !== true) {
        return { ok: false, reason: "requirements_unknown", detail: "the session was recorded without its requirements; pass `requires` (what it needs) or `unconstrained: true` (it needs nothing) to wake it" };
      }
      bound = opts.requires === undefined ? null : opts.requires;
      toCheck = opts.requires;
    } else {
      bound = rec.requires;
      toCheck = rec.requires ?? undefined;
    }
    const gaps = unmetRequirements(this.adapter.descriptor(), toCheck);
    if (gaps.length) return { ok: false, reason: "requirements_unmet", detail: gaps.map((g) => `${g.field}: needs ${g.required}, has ${g.actual}`).join("; ") };
    const epoch = rec.epoch + 1;
    const res = rec.snapshotRef ? await this.adapter.restore({ tenantId, sessionId, snapshotRef: rec.snapshotRef, epoch }) : ({ ok: false, reason: "no_snapshot" } as const);
    let continuity: Continuity;
    let note: string | null = null;
    if (res.ok) continuity = res.continuity;
    else if (opts.allowFresh) {
      await this.adapter.start({ tenantId, sessionId, profileId: rec.profileId, epoch });
      continuity = "reopened";
      note = `reopened from the profile: ${res.reason}`;
    } else return { ok: false, reason: res.reason };
    const m = await this.mutate(tenantId, sessionId, (r, now) =>
      r.state !== "suspended" ? failT(r, "session_not_running") : { ...own.reset(r.input, "restored", now, this.leaseMs), patch: { state: "running", epoch, snapshotRef: null, note, requires: r.requires === "unknown" ? bound : r.requires } },
    );
    if (!m.ok) return m;
    await this.restateFrameDemand(tenantId, sessionId);
    this.emit(tenantId, sessionId, { type: "state", state: "running", epoch, continuity });
    return { ok: true, continuity };
  }

  stop(tenantId: string, sessionId: string): Promise<{ ok: true } | Failure> {
    return this.lifecycleStep(tenantId, sessionId, () => this.stopNow(tenantId, sessionId));
  }

  private async stopNow(tenantId: string, sessionId: string): Promise<{ ok: true } | Failure> {
    const m = await this.mutate(tenantId, sessionId, (rec, now) => ({ ...own.reset(rec.input, "stopped", now, this.leaseMs), patch: { state: "stopped" } }));
    if (!m.ok) return m;
    await this.adapter.stop({ tenantId, sessionId });
    await this.store.releaseProfile(tenantId, m.rec.profileId, sessionId);
    this.emit(tenantId, sessionId, { type: "state", state: "stopped", epoch: m.rec.epoch });
    return { ok: true };
  }

  // ---- clients -----------------------------------------------------------------------------------------------------------------------------

  /**
   * Join (or rejoin) a session. Always answers with the current state, so a client with a gap loses nothing but the history; `replay` says whether
   * the events it missed are returned or must be rebuilt from `state`. Attaching never changes who owns input.
   */
  async attach(req: { tenantId: string; sessionId: string; clientId: string; versions: VersionRange; wantFrames?: boolean; cursor?: { logId: string; lastSeq: number } | null }): Promise<AttachResult> {
    const version = negotiateVersion(req.versions, this.versions);
    if (!version) return { ok: false, reason: "version_unsupported" };
    const rt = this.rt(req.tenantId, req.sessionId);
    // The history and its head are taken BEFORE the record is read and the pair is kept together (round-13 review H1). Problem: the head was read after
    // an await, so a handover that finished in between put its event into `headSeq` while the record shown still named the old owner, and a client that
    // went on from `headSeq` never saw the change. Premise: a record read after the head is at least as new as everything the head includes (an event is
    // published after its record is committed); the other order is not. A newer record than the head only repeats a change the client then receives.
    const head = rt.log.head;
    const replay = rt.log.since(req.cursor ?? null);
    const m = await this.mutate(req.tenantId, req.sessionId, (rec, now) => own.lapse(rec.input, now, this.leaseMs));
    if (!m.ok) return m;
    rt.clients.set(req.clientId, { version, viewing: (req.wantFrames ?? false) && !own.isRestricted(m.rec.input, req.clientId, "frames") });
    await this.syncFrameDemand(req.tenantId, req.sessionId);
    return { ok: true, version, logId: rt.log.logId, state: this.view(m.rec, rt, head), replay, frameDemand: rt.frameDemand };
  }

  /** Stop or start watching without touching the session: the task and its owner go on. */
  async setViewing(tenantId: string, sessionId: string, clientId: string, viewing: boolean): Promise<{ ok: true; frameDemand: boolean } | Failure> {
    const rt = this.rt(tenantId, sessionId);
    const c = rt.clients.get(clientId);
    if (!c) return { ok: false, reason: "not_attached" };
    const rec = await this.store.get(tenantId, sessionId);
    if (viewing && rec && own.isRestricted(rec.input, clientId, "frames")) return { ok: false, reason: "not_permitted", detail: "frames" };
    c.viewing = viewing;
    return { ok: true, frameDemand: await this.syncFrameDemand(tenantId, sessionId) };
  }

  async detach(tenantId: string, sessionId: string, clientId: string): Promise<void> {
    this.rt(tenantId, sessionId).clients.delete(clientId);
    await this.syncFrameDemand(tenantId, sessionId);
  }

  // ---- input ownership ---------------------------------------------------------------------------------------------------------------------

  async acquireInput(req: { tenantId: string; sessionId: string; clientId: string; kind: OwnerKind }): Promise<Granted | Failure> {
    const notAttached = this.requireClient(req);
    if (notAttached) return notAttached;
    const m = await this.mutate(req.tenantId, req.sessionId, (rec, now) => (rec.state !== "running" ? failT(rec, "session_not_running") : own.acquire(rec.input, req, now, this.leaseMs)), true);
    return m.ok ? { ok: true, generation: m.rec.input.generation, owner: m.rec.input.owner } : m;
  }

  /** The owner's heartbeat. Fails with `stale_generation` once the grant is gone: the client then acquires again and learns its new generation. */
  async renewInput(req: { tenantId: string; sessionId: string; clientId: string; generation: number }): Promise<{ ok: true } | Failure> {
    const m = await this.mutate(req.tenantId, req.sessionId, (rec, now) => own.renew(rec.input, req.clientId, req.generation, now, this.leaseMs));
    return m.ok ? { ok: true } : m;
  }

  async releaseInput(req: { tenantId: string; sessionId: string; clientId: string; generation: number }): Promise<{ ok: true } | Failure> {
    const m = await this.mutate(req.tenantId, req.sessionId, (rec, now) => own.release(rec.input, req.clientId, req.generation, now, this.leaseMs));
    return m.ok ? { ok: true } : m;
  }

  /** The person gives the session back to the agent (or the agent to a person): one step, no moment without an owner. */
  async transferInput(req: { tenantId: string; sessionId: string; clientId: string; generation: number; to: { kind: OwnerKind; clientId: string } }): Promise<Granted | Failure> {
    const m = await this.mutate(req.tenantId, req.sessionId, (rec, now) => own.transfer(rec.input, { clientId: req.clientId, generation: req.generation }, req.to, now, this.leaseMs), true);
    return m.ok ? { ok: true, generation: m.rec.input.generation, owner: m.rec.input.owner } : m;
  }

  /** Platform side: withdraw one client's right to write (consent taken back). Not undone by a reconnect or a restore. */
  async revokeClient(tenantId: string, sessionId: string, clientId: string): Promise<{ ok: true } | Failure> {
    const m = await this.mutate(tenantId, sessionId, (rec, now) => own.revokeClient(rec.input, clientId, now, this.leaseMs));
    return m.ok ? { ok: true } : m;
  }

  /**
   * Platform side: narrow what one client may do without taking its seat (`deny` lists capabilities; an empty list lifts the narrowing). Kept in the
   * record, so a reconnect, a host restart and a restore do not bring a withdrawn right back. A client watching when `frames` is withdrawn stops at once.
   */
  async restrictClient(tenantId: string, sessionId: string, clientId: string, deny: readonly Capability[]): Promise<{ ok: true } | Failure> {
    const m = await this.mutate(tenantId, sessionId, (rec) => ({ ok: true, input: own.restrictClient(rec.input, clientId, deny), changes: [] }));
    if (!m.ok) return m;
    const c = this.runtimes.get(`${tenantId}\u0000${sessionId}`)?.clients.get(clientId);
    if (c && deny.includes("frames")) {
      c.viewing = false;
      await this.syncFrameDemand(tenantId, sessionId);
    }
    return { ok: true };
  }

  // ---- observation -------------------------------------------------------------------------------------------------------------------------

  /**
   * What the application shows now, with a reference a later command names as its basis. Only the current owner of input gets one. The reference is
   * sealed to this tenant, session, client, epoch and generation, so every change of ownership (takeover, release, transfer, lapse, revocation,
   * restore) ends it here, whatever the environment remembers. That the screen itself still holds is the environment's check, at the effect.
   */
  async observe(req: { tenantId: string; sessionId: string; clientId: string; generation: number }): Promise<{ ok: true; observation: string; content?: unknown } | Failure> {
    const notAttached = this.requireClient(req);
    if (notAttached) return notAttached;
    if (!this.adapter.capabilities().has("observation") || !this.adapter.observe) return { ok: false, reason: "unsupported", detail: "observation" };
    const owned = () =>
      this.mutate(req.tenantId, req.sessionId, (rec, now) => {
        const lapsed = own.lapse(rec.input, now, this.leaseMs);
        const cur = lapsed.input;
        const bad: RejectReason | null = rec.state !== "running" ? "session_not_running"
          : own.checkWriter(cur, req.clientId, req.generation)
            ?? (own.isRestricted(cur, req.clientId, "observation") || own.isRestricted(cur, req.clientId, "frames") ? "not_permitted" : null);
        return bad ? { ok: false, reason: bad, input: cur, changes: lapsed.changes } : lapsed;
      });
    const before = await owned();
    if (!before.ok) return before;
    let seen;
    try {
      seen = await this.adapter.observe({ tenantId: req.tenantId, sessionId: req.sessionId });
    } catch {
      return { ok: false, reason: "action_failed", detail: "observe failed" };
    }
    // Asked again: the content must not reach a client that lost the session while the environment was answering.
    const after = await owned();
    if (!after.ok) return after;
    if (after.rec.epoch !== before.rec.epoch) return { ok: false, reason: "stale_generation" };
    const seal = this.sealOf(req, before.rec.epoch, seen.observation);
    return { ok: true, observation: `${seal}.${seen.observation}`, ...(seen.content === undefined ? {} : { content: seen.content }) };
  }

  // ---- commands ----------------------------------------------------------------------------------------------------------------------------

  async submit(env: CommandEnvelope): Promise<CommandResult> {
    const rej = (reason: RejectReason, detail?: string): CommandResult => ({ status: "rejected", reason, ...(detail ? { detail } : {}) });
    const { tenantId, sessionId } = env;
    if (this.requireClient(env)) return rej("not_attached");
    // Before the ledger (round-10 review B4): a number an environment cannot keep exactly (1.5, NaN, 2^60) must not become part of a command's
    // identity in any store, and nothing is written for it.
    if (!Number.isSafeInteger(env.seq) || env.seq < 1 || !Number.isSafeInteger(env.generation) || env.generation < 0) return rej("invalid_command", "generation and seq are whole numbers; seq starts at 1");
    if (env.observation !== undefined && typeof env.observation !== "string") return rej("invalid_command", "observation is a string returned by observe");
    const summary = describeAction(env.action);
    const key = ledgerKey(env.clientId, env.generation, env.seq);

    const need = requiredCapability(env.action);
    if (!this.adapter.capabilities().has(need)) return this.rejectCommand(env, summary, "unsupported");
    // A basis nobody can check is refused, never dropped.
    if (env.observation !== undefined && !this.adapter.capabilities().has("observation")) return this.rejectCommand(env, summary, "unsupported");
    const recNow = await this.store.get(tenantId, sessionId);
    if (!recNow) return rej("unknown_session");
    if (own.isRestricted(recNow.input, env.clientId, need) || (env.observation !== undefined && own.isRestricted(recNow.input, env.clientId, "observation"))) return this.rejectCommand(env, summary, "not_permitted");

    // The claim is the idempotency point: a retry, or the same command arriving twice at once, finds the first one here and gets its recorded
    // outcome. Done before the checks so the loser of a race is told `pending`, not `stale_sequence` (which would invite a duplicate).
    const entry: LedgerEntry = { key, clientId: env.clientId, generation: env.generation, seq: env.seq, summary, digest: this.digestOf(env.observation === undefined ? env.action : { action: env.action, observation: env.observation }), state: "accepted", reason: null, eventSeq: null, at: this.now() };
    const prior = await this.store.claimLedger(tenantId, sessionId, entry);
    if (prior) return this.replayOf(prior, entry.digest);

    // The environment's own reference, set only when the seal matches the record the command is accepted under.
    let basis: string | undefined;
    const m = await this.mutate(tenantId, sessionId, (rec, now) => {
      // A grant whose lease ended is gone before this command is looked at: a silent owner must not write because nobody has asked since.
      const lapsed = own.lapse(rec.input, now, this.leaseMs);
      const cur = lapsed.input;
      const refuse = (reason: RejectReason): own.Transition => ({ ok: false, reason, input: cur, changes: lapsed.changes });
      if (rec.state !== "running") return refuse("session_not_running");
      const bad = own.checkWriter(cur, env.clientId, env.generation);
      if (bad) return refuse(bad);
      // Sequence numbers only rise within a generation. One at or below the mark with no ledger entry has an unknown past: refused, because
      // applying it could repeat an effect (the ledger window is bounded, the mark is not).
      if (env.seq <= cur.lastSeq) return refuse("stale_sequence");
      if (env.observation === undefined) {
        if (this.requireObservation && cur.owner?.kind === "agent") return refuse("observation_required");
      } else {
        const dot = env.observation.indexOf(".");
        const raw = env.observation.slice(dot + 1);
        if (dot < 0 || env.observation.slice(0, dot) !== this.sealOf(env, rec.epoch, raw)) return refuse("stale_observation");
        basis = raw;
      }
      return { ok: true, input: { ...cur, lastSeq: env.seq, leaseUntil: now + this.leaseMs }, changes: lapsed.changes };
    }, true);
    if (!m.ok) {
      await this.store.deleteLedger(tenantId, sessionId, key); // never accepted: leaves no trace that could later be mistaken for an effect
      return this.rejectCommand(env, summary, m.reason);
    }

    const fence = { epoch: m.rec.epoch, generation: env.generation };
    let outcome: "applied" | "rejected" | "unknown";
    let reason: RejectReason | undefined;
    try {
      const res = await this.adapter.apply({ tenantId, sessionId }, { action: env.action, fence, seq: env.seq, ...(basis === undefined ? {} : { observation: basis }) });
      if (res.ok) outcome = "applied";
      else {
        outcome = "rejected";
        reason = res.reason === "stale_fence" ? "stale_generation" : res.reason;
      }
    } catch {
      outcome = "unknown";
    }
    if (outcome === "unknown" && !(await this.closeUpTo(tenantId, sessionId, env.generation, env.seq, false))) {
      // Not `unknown` yet (round-10 review B2). Problem: a call that threw, or ran past its bound, can leave a child that still types; `unknown` let the
      // sender resolve `effect_absent` and send a new sequence, and the old child then landed over it. The environment could not end it, so the entry stays
      // `accepted`: a replay answers `pending`, and `recover()` retries the closure and reports it until it succeeds.
      return { status: "pending", generation: env.generation, seq: env.seq };
    }
    const to = outcome === "applied" ? "applied" : outcome === "unknown" ? "unknown" : "absent";
    const done = await this.settleThenPublish(tenantId, sessionId, entry, to, reason ?? null, "accepted", { type: "command", generation: env.generation, seq: env.seq, clientId: env.clientId, summary, outcome, ...(reason ? { reason } : {}) });
    // Settled only while the entry is still `accepted` (round-9 review H1): `recover()` may have closed it as `unknown` while this call stalled, and a
    // sender may have resolved it since; a late answer of this call overwrote that. When it was closed, the closed record is the truth for everyone, this
    // caller included: it is told `unknown`, whatever its own call saw.
    if (!done) return { status: "unknown", generation: env.generation, seq: env.seq };
    if (outcome === "applied") return { status: "applied", receipt: { generation: env.generation, seq: env.seq, eventSeq: done.eventSeq }, replayed: false };
    if (outcome === "unknown") return { status: "unknown", generation: env.generation, seq: env.seq };
    return rej(reason ?? "action_failed");
  }

  /**
   * After a crash or a lost call: commands left `accepted` are `unknown` (the host cannot tell whether the environment ran them), and a session
   * caught in `starting` is failed. Run once when a host takes over a store. Nothing is re-sent: a person or the agent reconciles first by looking
   * at the application (PROTOCOL.md), then calls `resolveCommand`.
   *
   * Precondition (round-11 review B1): the executor that accepted these commands is gone — `recover()` runs when a host takes over a store, after the
   * previous holder of that store has ended (the supervisor's exclusive hold on it), never beside a live one: a live executor's commands are `accepted`
   * for the moment, and calling them `unknown` would be false. An environment that can leave an executor behind (a child process, a guest agent)
   * does not rely on this: it implements `closeCommands`, a boundary the late executor meets, and the host calls it. `effectsEndWithExecutor` is
   * only for an environment whose every effect dies with the process that started it, and it is a statement that the host cannot check.
   *
   * A command is called `unknown` only after nothing can still turn it into `applied` (round-9 review H1, round-10 review H1 and B3):
   *  - the session record is read AFTER the ledger, so the epoch and generation used below are the ones the session has now, not the ones a listing
   *    taken earlier saw (a session resumed in between has a new epoch);
   *  - a running session's fence is stated again first: the host may have died between writing a new owner and completing its fence;
   *  - entries of an older generation are ended by that fence (the floor refuses them and the environment reaps what they started);
   *  - entries of the current generation are closed only for the client that owns it: a stranger's claim is written before authorization, and
   *    closing «up to its seq» would have refused the real owner's next 10 000 commands. A stranger's entry never ran, and is recorded as such;
   *  - entries of a generation the record has not reached are left `accepted` and reported: their meaning is not known here;
   *  - an environment that offers no way to close, and does not say its effects end with its executor, leaves all of its entries `accepted`.
   * Rejected: marking first and refusing late settlements only (the effect itself would still land). A refusal to close is reported in `unclosed`,
   * never papered over as `unknown`.
   */
  async recover(): Promise<{ unknown: { tenantId: string; sessionId: string; key: string }[]; unclosed: { tenantId: string; sessionId: string; key: string }[] }> {
    const unknown: { tenantId: string; sessionId: string; key: string }[] = [];
    const unclosed: { tenantId: string; sessionId: string; key: string }[] = [];
    for (const listed of await this.store.list()) {
      if (listed.state === "starting") {
        await this.store.update(listed.tenantId, listed.sessionId, listed.version, { ...strip(listed), state: "failed", note: "the host restarted while starting" });
        await this.store.releaseProfile(listed.tenantId, listed.profileId, listed.sessionId);
      }
      if (listed.state === "suspending") {
        // The host died between asking the environment to save and writing the reference: whether a snapshot exists is not known here, so none is
        // claimed. Waking gives `no_snapshot`; `allowFresh` reopens from the profile.
        await this.store.update(listed.tenantId, listed.sessionId, listed.version, { ...strip(listed), state: "suspended", snapshotRef: null, note: "the host restarted while suspending" });
      }
      const { tenantId, sessionId } = listed;
      const accepted = await this.store.listLedger(tenantId, sessionId, "accepted");
      if (!accepted.length) continue;
      const cur = (await this.store.get(tenantId, sessionId)) ?? listed;
      const ref = { tenantId, sessionId };
      const leave = (e: LedgerEntry) => unclosed.push({ ...ref, key: e.key });
      const closable = !!this.adapter.closeCommands || this.adapter.effectsEndWithExecutor === true;
      let fenced = closable;
      if (closable && cur.state === "running") {
        try { await this.confirmFence(tenantId, sessionId, cur.epoch, cur.input.generation); } catch { fenced = false; }
      }
      if (!fenced) { accepted.forEach(leave); continue; }
      const byGeneration = new Map<number, LedgerEntry[]>();
      for (const e of accepted) byGeneration.set(e.generation, [...(byGeneration.get(e.generation) ?? []), e]);
      for (const [generation, entries] of byGeneration) {
        // A generation the record has not reached is unknown territory in every state, not only while running (round-11 review H1: a suspended
        // session skipped the test, and a stray claim of a later generation was closed and called `unknown`).
        if (generation > cur.input.generation) { entries.forEach(leave); continue; }
        let ended = entries;
        if (cur.state === "running" && generation === cur.input.generation) {
          const owner = cur.input.owner?.clientId;
          for (const e of entries.filter((x) => x.clientId !== owner)) {
            await this.settleThenPublish(tenantId, sessionId, e, "absent", "not_owner", "accepted", { type: "command", generation: e.generation, seq: e.seq, clientId: e.clientId, summary: e.summary, outcome: "rejected", reason: "not_owner" });
          }
          ended = entries.filter((x) => x.clientId === owner);
        }
        if (!ended.length) continue;
        // Older generations of a running session are ended by the fence above; a session that is not running has no fence to rely on, so it is closed.
        const needsClose = !(cur.state === "running" && generation < cur.input.generation);
        if (needsClose && !(await this.closeUpTo(tenantId, sessionId, generation, Math.max(...ended.map((x) => x.seq)), true))) { ended.forEach(leave); continue; }
        for (const e of ended) {
          if (await this.settleThenPublish(tenantId, sessionId, e, "unknown", null, "accepted", { type: "command", generation: e.generation, seq: e.seq, clientId: e.clientId, summary: e.summary, outcome: "unknown" })) unknown.push({ ...ref, key: e.key });
        }
      }
    }
    return { unknown, unclosed };
  }

  /** The sender of an `unknown` command says what it saw in the application. `effect_absent` frees the sender to issue a NEW command; the old key stays spent. */
  async resolveCommand(req: { tenantId: string; sessionId: string; clientId: string; generation: number; seq: number; outcome: "effect_observed" | "effect_absent" }): Promise<{ ok: true } | Failure> {
    if (this.requireClient(req)) return { ok: false, reason: "not_attached" };
    const e = await this.store.getLedger(req.tenantId, req.sessionId, ledgerKey(req.clientId, req.generation, req.seq));
    if (!e) return { ok: false, reason: "stale_sequence", detail: "no such command" };
    if (e.state !== "unknown") return { ok: false, reason: "busy", detail: `state is ${e.state}` };
    const won = await this.settleThenPublish(req.tenantId, req.sessionId, e, req.outcome === "effect_observed" ? "applied" : "absent", null, "unknown", { type: "command_resolved", generation: e.generation, seq: e.seq, outcome: req.outcome });
    if (!won) return { ok: false, reason: "busy", detail: "settled by someone else meanwhile" };
    return { ok: true };
  }

  // ---- internals ---------------------------------------------------------------------------------------------------------------------------

  private rt(tenantId: string, sessionId: string): Runtime {
    const key = `${tenantId}\u0000${sessionId}`;
    let r = this.runtimes.get(key);
    if (!r) {
      r = { log: new EventLog(this.maxEvents, this.now, this.newId()), clients: new Map(), frameDemand: false, fenced: null, fencing: null, unpublished: [], settling: new Map(), ownerVersion: 0, lifecycle: Promise.resolve() };
      this.runtimes.set(key, r);
    }
    return r;
  }

  /** Keyed digest of the full action (canonical JSON, sorted keys). */
  private digestOf(action: unknown): string {
    return createHmac("sha256", this.digestKey).update(canonical(action)).digest("hex");
  }

  private sealOf(r: { tenantId: string; sessionId: string; clientId: string; generation: number }, epoch: number, raw: string): string {
    return this.digestOf(["observation", r.tenantId, r.sessionId, r.clientId, epoch, r.generation, raw]);
  }

  /** A start or restore leaves frame demand off in the environment; the clients still watching are the truth, so it is stated again (defect 7). */
  private async restateFrameDemand(tenantId: string, sessionId: string): Promise<void> {
    const rt = this.rt(tenantId, sessionId);
    if (rt.frameDemand) await this.adapter.setFrameDemand({ tenantId, sessionId }, true);
  }

  private requireClient(r: { tenantId: string; sessionId: string; clientId: string }): Failure | null {
    // Looked up without creating: a stranger's guesses must not grow the host's memory.
    return this.runtimes.get(`${r.tenantId}\u0000${r.sessionId}`)?.clients.has(r.clientId) ? null : { ok: false, reason: "not_attached" };
  }

  /** One lifecycle step of the session at a time, in call order; a step that fails does not hold the next one back. See `Runtime.lifecycle`. */
  private lifecycleStep<T>(tenantId: string, sessionId: string, fn: () => Promise<T>): Promise<T> {
    const rt = this.rt(tenantId, sessionId);
    const run = rt.lifecycle.then(fn, fn);
    rt.lifecycle = run.catch(() => undefined);
    return run;
  }

  private emit(tenantId: string, sessionId: string, body: SessionEventBody) {
    return this.rt(tenantId, sessionId).log.append(body);
  }

  private view(rec: SessionRecord, rt: Runtime, head: number = rt.log.head): SessionView {
    return { state: rec.state, epoch: rec.epoch, generation: rec.input.generation, owner: rec.input.owner, capabilities: [...this.adapter.capabilities()], headSeq: head, note: rec.note, environment: this.adapter.descriptor() };
  }

  private async syncFrameDemand(tenantId: string, sessionId: string): Promise<boolean> {
    const rt = this.rt(tenantId, sessionId);
    const wanted = [...rt.clients.values()].some((c) => c.viewing);
    if (wanted !== rt.frameDemand) {
      rt.frameDemand = wanted;
      this.emit(tenantId, sessionId, { type: "frame_demand", wanted });
      await this.adapter.setFrameDemand({ tenantId, sessionId }, wanted);
    }
    return wanted;
  }

  private async rejectCommand(env: CommandEnvelope, summary: string, reason: RejectReason): Promise<CommandResult> {
    this.emit(env.tenantId, env.sessionId, { type: "command", generation: env.generation, seq: env.seq, clientId: env.clientId, summary, outcome: "rejected", reason });
    return { status: "rejected", reason };
  }

  /** The recorded outcome of a command seen before (the key is already the sender's own). The same key with other content (compared by keyed digest of the whole action, not by its redacted summary) is refused. */
  private replayOf(e: LedgerEntry, digest: string): CommandResult {
    if (e.digest !== digest) return { status: "rejected", reason: "duplicate_conflict" };
    switch (e.state) {
      case "applied":
        return { status: "applied", receipt: { generation: e.generation, seq: e.seq, eventSeq: e.eventSeq ?? 0 }, replayed: true };
      case "accepted":
        return { status: "pending", generation: e.generation, seq: e.seq };
      case "unknown":
        return { status: "unknown", generation: e.generation, seq: e.seq };
      case "absent":
        return { status: "rejected", reason: e.reason ?? "action_failed", detail: "recorded as not applied" };
    }
  }

  /**
   * Settle first, publish only if this call won, then add the event's number (round-10 review H2). Problem: the event was emitted before the conditional
   * settle, so the loser of a race (a late `apply` against a closure by `recover()`) had already published an outcome that contradicted the record.
   * Premise: the ledger is the truth and the log follows it; a log entry exists only for a state change that happened. The second write only fills in
   * `eventSeq`, conditional on the state this call set, so it cannot undo a later change; until it lands a replay shows `eventSeq` 0.
   */
  private settleThenPublish(tenantId: string, sessionId: string, entry: LedgerEntry, to: LedgerEntry["state"], reason: RejectReason | null, from: LedgerEntry["state"], body: SessionEventBody): Promise<{ eventSeq: number } | null> {
    // Round-11 review H2. Problem: two transitions of one command that both win (`accepted → unknown`, then a resolution `unknown → applied`) each
    // publish after their own write returns; the store may show the first to a reader before its caller resumes, and the second then published first
    // («resolved», then «unknown»). Premise: the ledger key is the unit of order, so the settlements of one key in this process run one after
    // another, each through its own publication. Another process has its own log, so its order is its own.
    const rt = this.rt(tenantId, sessionId);
    const prev = rt.settling.get(entry.key) ?? Promise.resolve();
    const run = prev.then(async () => {
      const next: LedgerEntry = { ...entry, state: to, reason, eventSeq: null };
      if (!(await this.store.settleLedger(tenantId, sessionId, next, from))) return null;
      const ev = this.emit(tenantId, sessionId, body);
      await this.store.settleLedger(tenantId, sessionId, { ...next, eventSeq: ev.seq }, to);
      return { eventSeq: ev.seq };
    });
    const tail = run.then(() => undefined, () => undefined);
    rt.settling.set(entry.key, tail);
    void tail.then(() => { if (rt.settling.get(entry.key) === tail) rt.settling.delete(entry.key); });
    return run;
  }

  /**
   * Ask the environment to close `generation` up to `seq`: from its return no command of that range takes effect and none is still running.
   * `true` = closed, or (only when `executorGone`) the environment says every effect it starts ends with its own executor. `false` = it could not
   * (a throw) or has no way and makes no such statement: the caller must not call the command `unknown`. Nature: guard against a false `unknown`.
   * Round-16 review B3: `effectsEndWithExecutor` is a statement about the executor's DEATH. When `apply` merely threw (a timeout, an error) the
   * executor is alive and the call it left behind runs on, so there that statement proves nothing: only `closeCommands` can answer, and without it
   * the command stays `accepted` until `recover()` runs after the executor is gone.
   */
  private async closeUpTo(tenantId: string, sessionId: string, generation: number, seq: number, executorGone: boolean): Promise<boolean> {
    if (this.adapter.closeCommands) {
      try { await this.adapter.closeCommands({ tenantId, sessionId }, { generation, seq }); return true; } catch { return false; }
    }
    return executorGone && this.adapter.effectsEndWithExecutor === true;
  }

  /** Publishes an ownership event unless one of a newer record version is already out (see `Runtime.ownerVersion`). */
  private publishOwner(tenantId: string, sessionId: string, version: number, body: SessionEventBody): void {
    const rt = this.rt(tenantId, sessionId);
    if (version < rt.ownerVersion) return;
    rt.ownerVersion = version;
    this.emit(tenantId, sessionId, body);
  }

  /**
   * No public answer shows an owner or a generation whose fence has not completed (round-12 review H1). Problem: `attach` and `renewInput` returned the
   * record a transfer had already committed while `adapter.fence` for it was still running, so a client saw the new owner, and the new owner could renew,
   * while the old executor was still allowed to write. Premise: a record that names an owner is a statement that the previous holder is ended; whoever
   * returns one must have seen the fence of that (epoch, generation) complete. Not asked of a session that is not running (nothing is fenced) or has
   * no owner (nobody may type). A fence that fails answers `busy`: the state is not known to be safe, so it is not shown.
   */
  private async barrier(tenantId: string, sessionId: string, rec: SessionRecord): Promise<boolean> {
    if (rec.state !== "running" || !rec.input.owner) return true;
    const rt = this.rt(tenantId, sessionId);
    if (covers(rt.fenced, rec.epoch, rec.input.generation)) return true;
    try { await this.confirmFence(tenantId, sessionId, rec.epoch, rec.input.generation); return true; } catch { return false; }
  }

  /**
   * `confirmFence` that answers instead of throwing (round-13 review H2). Problem: a fence the environment could not complete reached the caller of
   * `attach` or a grant as a rejected promise, while the same failure one step later (`barrier`) answered `busy`. Premise: a fence that failed means the
   * old holder is not known to be ended, so no owner is shown and no grant is given, and the answer is the same everywhere: `busy`, retry. The change that
   * was committed stays committed, and its events wait in `unpublished` until a fence completes.
   */
  private async fenced(tenantId: string, sessionId: string, epoch: number, generation: number): Promise<boolean> {
    try { await this.confirmFence(tenantId, sessionId, epoch, generation); return true; } catch { return false; }
  }

  /**
   * Have the environment raise its fence to (epoch, generation) and return only when that has finished, on this call or on one already running for the
   * same pair. A failed fence is forgotten, so the next caller starts it again. Events held back for it are published when it completes.
   */
  private async confirmFence(tenantId: string, sessionId: string, epoch: number, generation: number): Promise<void> {
    const rt = this.rt(tenantId, sessionId);
    const key = `${epoch}:${generation}`;
    if (!covers(rt.fenced, epoch, generation)) {
      if (rt.fencing?.key !== key) {
        const done = this.adapter.fence({ tenantId, sessionId }, { epoch, generation }).then(() => {
          if (!covers(rt.fenced, epoch, generation)) rt.fenced = { epoch, generation };
        });
        const mine = { key, done };
        rt.fencing = mine;
        // Cleared whichever way it ends, so a failure is retried by the next caller and not remembered.
        const clear = () => { if (rt.fencing === mine) rt.fencing = null; };
        done.then(clear, clear);
      }
      await rt.fencing!.done;
    }
    const ready = rt.unpublished.filter((u) => covers(rt.fenced, u.epoch, u.generation)).sort((a, b) => a.version - b.version);
    rt.unpublished = rt.unpublished.filter((u) => !ready.includes(u));
    for (const u of ready) this.publishOwner(tenantId, sessionId, u.version, u.body);
  }

  /**
   * Read-modify-write of a record under compare-and-swap. A lapse noticed on the way is persisted even when the operation then fails, so the next
   * caller does not find an owner whose lease ended minutes ago. Raises the environment's fence before a grant is returned to its new holder.
   * With `confirm` (a grant or a command) the fence of the record's CURRENT (epoch, generation) is always confirmed, also when this call changed
   * nothing: it may be the second of two calls of the same new owner while the first one's fence is still running.
   */
  private async mutate(tenantId: string, sessionId: string, op: Op, confirm = false, onWrite?: (version: number) => void): Promise<{ ok: true; rec: SessionRecord } | Failure> {
    for (let i = 0; i < 6; i++) {
      const rec = await this.store.get(tenantId, sessionId);
      if (!rec) return { ok: false, reason: "unknown_session" };
      const t = op(rec, this.now());
      const patch = t.ok ? t.patch ?? {} : {};
      const changed = t.changes.length > 0 || Object.keys(patch).length > 0 || (t.ok && t.input !== rec.input);
      if (!changed) {
        if (t.ok && confirm && !(await this.fenced(tenantId, sessionId, rec.epoch, rec.input.generation))) return { ok: false, reason: "busy" };
        if (t.ok && !(await this.barrier(tenantId, sessionId, rec))) return { ok: false, reason: "busy" };
        return t.ok ? { ok: true, rec } : { ok: false, reason: t.reason };
      }
      const next = await this.store.update(tenantId, sessionId, rec.version, { ...strip(rec), ...patch, input: t.input });
      if (!next) continue;
      onWrite?.(next.version);
      // The events follow the fence (round-10 review B1): a client that sees `owner_changed` may act at once, and the old holder must be ended first.
      const events: SessionEventBody[] = t.changes.map((c) => ({ type: "owner_changed", generation: c.generation, owner: c.owner, cause: c.cause }));
      const rt = this.rt(tenantId, sessionId);
      if (next.input.generation !== rec.input.generation || next.epoch !== rec.epoch || (confirm && t.ok)) {
        rt.unpublished.push(...events.map((body) => ({ epoch: next.epoch, generation: next.input.generation, version: next.version, body })));
        if (!(await this.fenced(tenantId, sessionId, next.epoch, next.input.generation))) return { ok: false, reason: "busy" };
      } else {
        for (const b of events) this.publishOwner(tenantId, sessionId, next.version, b);
        if (t.ok && !(await this.barrier(tenantId, sessionId, next))) return { ok: false, reason: "busy" };
      }
      return t.ok ? { ok: true, rec: next } : { ok: false, reason: t.reason };
    }
    return { ok: false, reason: "busy" };
  }
}

/** `have` is a completed fence at or above (epoch, generation): epochs compare first, generations within one epoch. */
function covers(have: { epoch: number; generation: number } | null, epoch: number, generation: number): boolean {
  return !!have && (have.epoch > epoch || (have.epoch === epoch && have.generation >= generation));
}

function strip(rec: SessionRecord): Omit<SessionRecord, "version"> {
  const rest: Partial<SessionRecord> = { ...rec };
  delete rest.version;
  return rest as Omit<SessionRecord, "version">;
}

function failT(rec: SessionRecord, reason: RejectReason): own.Transition {
  return { ok: false, reason, input: rec.input, changes: [] };
}

/** Canonical JSON: object keys sorted, so equal actions give equal text whatever the order the client built them in. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// Author: Igor Gordienko
// What an environment gives the SDK. A plain Linux process, a container and a microVM implement the same interface and pass the same
// scenarios; they differ only in `capabilities()` and in how fast they answer. The SDK never branches on `kind`.
//
// Fencing: `apply` receives the generation the host accepted the command under, and the environment keeps the highest generation it has been told
// (`fence`) or has seen. A command whose generation is lower is refused by the environment itself. The host's own check and this one are two
// independent proofs, as PROTOCOL.md asks, because a command can pass the host and then wait a while before it reaches the application.
import type { Capability, Continuity, InputAction } from "./contract.ts";
import type { EnvironmentDescriptor } from "./descriptor.ts";

export interface Fence {
  epoch: number;
  generation: number;
}

export type ApplyResult =
  | { ok: true }
  /** Definitely not applied. */
  | { ok: false; reason: "stale_fence" | "stale_observation" | "unsupported" | "action_failed"; detail?: string };

/** A view of one session: the reference and what was shown under it, taken from one state of the application. */
export interface Observation {
  observation: string;
  /** Environment-specific (a frame, an accessibility tree, a text). The SDK passes it through and never stores or logs it. */
  content?: unknown;
}

export type RestoreResult = { ok: true; continuity: Continuity } | { ok: false; reason: "no_snapshot" | "incompatible_snapshot" };

/**
 * Names one session of one tenant. Every adapter call carries both: an environment that keyed by `sessionId` alone would let two tenants who
 * chose the same id share one application, one profile directory and one fence (tenant isolation).
 */
export interface SessionRef {
  tenantId: string;
  sessionId: string;
}

export interface EnvironmentAdapter {
  readonly kind: string;
  /** What this environment IS: isolation, where the data lives, what it keeps across updates. Stated by the adapter, never inferred from `kind`. */
  descriptor(): EnvironmentDescriptor;
  capabilities(): ReadonlySet<Capability>;
  /** Start (or start again) the session's environment with the profile. Opens the application anew: `continuity` is `reopened`. */
  start(session: { tenantId: string; sessionId: string; profileId: string; epoch: number }): Promise<void>;
  stop(ref: SessionRef): Promise<void>;
  /** Save the running state. `null` = this environment cannot keep a process asleep (a plain process, no snapshot). */
  suspend(ref: SessionRef): Promise<{ snapshotRef: string } | null>;
  restore(session: { tenantId: string; sessionId: string; snapshotRef: string; epoch: number }): Promise<RestoreResult>;
  fence(ref: SessionRef, fence: Fence): Promise<void>;
  /**
   * Required with the `observation` capability. `content` and the reference must describe the same state: a reference taken after the picture
   * would vouch for a screen the sender never saw.
   */
  observe?(ref: SessionRef): Promise<Observation>;
  /**
   * May throw: a throw means the effect is unknown, and the host records it so.
   * A command carrying `observation` is applied only while that view still holds, tested in the same step as the effect; otherwise
   * `stale_observation`. A reference this environment never issued, or issued for another session, does not hold. What counts as a change (any
   * repaint, a new window, a moved target) is the environment's to judge, and it must err towards refusing.
   */
  apply(ref: SessionRef, command: { action: InputAction; fence: Fence; seq: number; observation?: string }): Promise<ApplyResult>;
  /**
   * Optional (see `effectsEndWithExecutor`). The host calls it before it publishes a command as `unknown`: after a crash in `recover()`, and when
   * `apply` itself threw. From its return no command of this session of `generation`, with a `seq` at or below `upTo.seq`, takes effect any more,
   * and none is still running (an effect already in flight has ended or been ended, an executor that is late to start it is refused). A throw means
   * «not closed»: the host leaves those commands `accepted` and reports them, because marking them `unknown` while a stale executor can still run them
   * would let a sender resolve `effect_absent` and send a new sequence over an effect that then lands (round-9 review H1, round-10 review B2).
   * Motivation: `unknown` is only true when nothing can still turn it into `applied`; the host's ledger cannot know that, the environment can.
   * Keyed by `generation` and not by epoch (round-10 review B3): a generation number is never reused, not even by a restore (`ownership.reset`
   * starts a newer one), so `(generation, seq)` names one command in every epoch, and a closure written for a stale snapshot of the session record
   * cannot miss the epoch the command will actually run in.
   */
  closeCommands?(ref: SessionRef, upTo: { generation: number; seq: number }): Promise<void>;
  /**
   * An environment without `closeCommands` says here that every effect it can start ends with its own executor (a single process that applies
   * in-line), so after that executor is gone nothing can still run an accepted command. Absent or false, such an environment is assumed to be able
   * to leave a stale executor behind, and `recover()` leaves its accepted commands `accepted` and reports them `unclosed` (round-10 review H4: an
   * adapter written before `closeCommands` existed kept the old defect for ever, silently). Nature: guard against a false `unknown`.
   * It holds only when `recover()` runs after the previous executor has ended (see there): it is a statement about the process, never a test of it
   * (round-11 review B1: a double that declared it and kept a live executor behind produced the effect twice). An environment that can keep an
   * executor alive past its host must implement `closeCommands` instead. For the same reason it is never used when `apply` itself threw (round-16
   * review B3): the executor is then alive and the call it left behind runs on, so the command stays `accepted` (answered `pending`) until `recover()`.
   */
  readonly effectsEndWithExecutor?: boolean;
  /**
   * Encode and send frames only while someone watches. `start` and `restore` leave the demand OFF: the host states it again after each of them,
   * because a new incarnation knows nothing of the viewers (review defect 7).
   */
  setFrameDemand(ref: SessionRef, wanted: boolean): Promise<void>;
}

// Author: Igor Gordienko
// The wire contract of the agent computer: what a client may ask of a session, what it gets back, and which events it can read again after a
// reconnect. Pure types and small functions, no I/O (PROTOCOL.md: a release never cuts work; one name per concept).
//
// Why a contract of its own: the environment under a session (a plain Linux process, a container, a microVM) is chosen per run and changes with
// the platform's isolation decision, while the person's window, the agent's task and the clients (web, native) must not. Everything a client
// may rely on is therefore here and everything an environment may differ in is a named capability, never a silent no-op.
//
// Three numbers are never mixed (PROTOCOL.md): the contract version (code compatibility), the input generation (who may write) and the command
// sequence (which attempt). A version change alone never ends a session; a generation change refuses the previous owner; a sequence number
// protects against a duplicate effect after a retry.

export type ContractVersion = { major: number; minor: number };

/** The version this package speaks. 1.x is a draft until two environments pass the same scenarios (PROTOCOL.md, publication rule). */
export const CONTRACT_VERSION: ContractVersion = { major: 1, minor: 0 };
export const CONTRACT_STAGE = "draft" as const;

export interface VersionRange {
  min: ContractVersion;
  max: ContractVersion;
}

export function compareVersion(a: ContractVersion, b: ContractVersion): number {
  return a.major !== b.major ? a.major - b.major : a.minor - b.minor;
}

/**
 * The highest version both sides can speak, or null when the ranges do not meet. Compatibility is a checked range, not an equal build number
 * (PROTOCOL.md: check capabilities independently); an optional field is a minor step, a changed meaning is a new major.
 */
export function negotiateVersion(a: VersionRange, b: VersionRange): ContractVersion | null {
  const top = compareVersion(a.max, b.max) <= 0 ? a.max : b.max;
  const bottom = compareVersion(a.min, b.min) >= 0 ? a.min : b.min;
  if (compareVersion(top, bottom) < 0) return null;
  return top;
}

/** What an environment can do. A command needing an absent capability is refused with `unsupported`, never dropped. */
export const CAPABILITIES = [
  "frames",
  "pointer",
  "keyboard",
  "clipboard",
  "audio",
  "ime",
  "resize",
  "structured-browser",
  "accessibility",
  /** The environment issues references to what it showed and refuses, at the effect, a command computed from a view that no longer holds. */
  "observation",
  "attended-device",
  "suspend",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export type PointerAction =
  | { type: "pointer"; kind: "move" | "down" | "up"; x: number; y: number; button?: "left" | "middle" | "right" }
  | { type: "pointer"; kind: "wheel"; x: number; y: number; dx: number; dy: number };

/** An input the owner of a session may send. Text and key codes can carry a secret: they never reach a journal or an event verbatim. */
export type InputAction =
  | { type: "device"; observation: string; authorization: string; operation: import("./attended.ts").DeviceOperation }
  | PointerAction
  | { type: "key"; kind: "down" | "up"; code: string }
  | { type: "text"; text: string }
  | { type: "clipboard-set"; text: string }
  | { type: "resize"; width: number; height: number }
  | { type: "structured"; method: string; params?: unknown };

export function requiredCapability(a: InputAction): Capability {
  switch (a.type) {
    case "device": return "attended-device";
    case "pointer":
      return "pointer";
    case "key":
      return "keyboard";
    case "text":
      return "keyboard";
    case "clipboard-set":
      return "clipboard";
    case "resize":
      return "resize";
    case "structured":
      return "structured-browser";
  }
}

/** A value that may be written to a log or an event: the kind of input and its size, never the typed content or the key. */
export function describeAction(a: InputAction): string {
  switch (a.type) {
    case "device": return "device input";
    case "pointer":
      return `pointer ${a.kind}`;
    case "key":
      return `key ${a.kind}`;
    case "text":
      return `text ${a.text.length} chars`;
    case "clipboard-set":
      return `clipboard ${a.text.length} chars`;
    case "resize":
      return `resize ${a.width}x${a.height}`;
    case "structured":
      return `structured ${a.method}`;
  }
}

export type OwnerKind = "agent" | "human";
export interface Owner {
  kind: OwnerKind;
  clientId: string;
}

export type RejectReason =
  | "unknown_session" // also for a session of another tenant: existence is not disclosed
  | "version_unsupported"
  | "not_attached" // the host does not know this client (it restarted, or the client never attached): attach again, then retry
  | "session_not_running"
  | "profile_in_use"
  | "session_exists"
  | "revoked"
  | "not_permitted" // the platform withdrew this capability from this client (the client may still hold other rights)
  | "requirements_unmet" // the environment does not meet what the request requires; `detail` names each field, nothing is substituted
  | "requirements_unknown" // the session was recorded without its requirements: state them (or say there are none) to wake it
  | "held_by_human"
  | "held_by_other"
  | "not_owner"
  | "stale_generation" // the owner changed after this command was made
  | "stale_observation" // the view the command was computed from no longer holds: observe again and send a new command
  | "observation_required" // this host takes an agent's command only with the view it was computed from: observe, then send it
  | "future_generation"
  | "invalid_command" // `generation` or `seq` is not a whole number the ledger and every environment can keep (a safe integer, `seq` at least 1)
  | "stale_sequence" // an older sequence number with no recorded outcome: not applied, send it again as a new command
  | "duplicate_conflict" // the same key with different content
  | "unsupported" // the environment lacks the capability
  | "busy" // the record kept changing under the call; retry
  | "action_failed" // the application refused the input; nothing was applied
  | "no_snapshot"
  | "incompatible_snapshot";

/**
 * One command. `generation` is the one the client was granted; `seq` rises by at least one per command of that generation.
 * Both are whole numbers (safe integers, `seq` at least 1): the host refuses anything else as `invalid_command` BEFORE the command touches the ledger
 * (round-10 review B4). Problem: a fractional `seq` passed the host's only check (`seq <= lastSeq`) and was then written by an environment into a file
 * name it could not read back, so the closure of that very command was lost. Premise: the number is part of the command's identity in every store and
 * in every environment's own records, so it is made safe once, at the door, and not re-checked (or mis-parsed) in each of them.
 */
export interface CommandEnvelope {
  tenantId: string;
  sessionId: string;
  clientId: string;
  generation: number;
  seq: number;
  action: InputAction;
  /**
   * The view this command was computed from, as `ComputerHost.observe` returned it. A generation says who may write; it cannot say that the writer
   * looked again: a client granted input anew holds a current generation and may still act on a picture from before a person used the screen, and a
   * screen can change with no change of owner at all. Present, it is checked at the host (ownership) and at the effect (the screen). It needs the
   * `observation` capability; without it the command is refused as `unsupported`, never applied unchecked.
   */
  observation?: string;
}

export interface Receipt {
  generation: number;
  seq: number;
  /** The event log position of the outcome: a client that lost the answer reads it back from there. */
  eventSeq: number;
}

export type CommandResult =
  | { status: "applied"; receipt: Receipt; replayed: boolean }
  /** The command was accepted and its effect is not known (the environment failed mid-call, or the host restarted). Never retried by the SDK. */
  | { status: "unknown"; generation: number; seq: number }
  | { status: "pending"; generation: number; seq: number }
  | { status: "rejected"; reason: RejectReason; detail?: string };

export type OwnerChangeCause =
  | "acquired"
  | "released"
  | "transferred"
  | "human_takeover"
  | "lease_lapsed"
  | "revoked"
  | "suspended"
  | "stopped"
  | "restored";

/** `suspending` is the short interval in which the environment is being saved: the state and the snapshot reference are written together at its end. */
export type SessionState = "starting" | "running" | "suspending" | "suspended" | "stopped" | "failed";

/** Whether the running process survived or the application was opened again from its saved files: a person must be able to tell which. */
export type Continuity = "process" | "reopened";

export type SessionEventBody =
  | { type: "owner_changed"; generation: number; owner: Owner | null; cause: OwnerChangeCause }
  | { type: "command"; generation: number; seq: number; clientId: string; summary: string; outcome: "applied" | "unknown" | "rejected"; reason?: RejectReason }
  | { type: "command_resolved"; generation: number; seq: number; outcome: "effect_observed" | "effect_absent" }
  | { type: "state"; state: SessionState; epoch: number; continuity?: Continuity }
  | { type: "frame_demand"; wanted: boolean };

export type SessionEvent = SessionEventBody & { seq: number; at: number };

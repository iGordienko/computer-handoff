// Author: Igor Gordienko
// An in-memory environment that implements the whole adapter contract and does nothing else. It is a TEST DOUBLE: it proves the contract's logic
// (fencing, ownership, restore, reconnect) and says nothing about Chrome, LibreOffice or any real isolation; a real adapter must pass the same
// scenarios (PROTOCOL.md; a fake cannot establish browser support).
//
// It models one tiny application so the difference between «the process survived» and «the file was opened again» is observable: `text` types
// into an unsaved document, `structured save` writes it to the profile, a process snapshot keeps the unsaved text, a fresh start loads only the
// saved one.
import type { Capability, InputAction } from "./contract.ts";
import { CAPABILITIES } from "./contract.ts";
import type { ApplyResult, EnvironmentAdapter, Fence, Observation, RestoreResult, SessionRef } from "./adapter.ts";
import type { EnvironmentDescriptor } from "./descriptor.ts";

/** Keys every map by tenant AND id: the same ids in two tenants are two sessions, two profiles. */
const key = (r: SessionRef): string => `${r.tenantId}\u0000${r.sessionId}`;
const pkey = (tenantId: string, profileId: string): string => `${tenantId}\u0000${profileId}`;

interface Live {
  profileId: string;
  epoch: number;
  floor: Fence;
  document: string;
  frameDemand: boolean;
  running: boolean;
  /** Which state of the screen is showing. Taken from one counter and never reused, so a restored or restarted application cannot revive an old view. */
  view: number;
}

export interface ReferenceOptions {
  capabilities?: readonly Capability[];
  /** False models a plain process: it cannot sleep with its memory. */
  canSuspend?: boolean;
  /** Awaited before each command reaches the application, after the host accepted it. Throw to model a failure mid-call; await a gate to model a delay. */
  beforeApply?: (ref: SessionRef, action: InputAction, fence: Fence) => Promise<void> | void;
  /** Awaited at the start of each `fence`, before the floor is raised: await a gate to model a fence that is slow, throw to model one that fails. */
  beforeFence?: (ref: SessionRef, fence: Fence) => Promise<void> | void;
  /** Awaited at the start of each `restore`, before the memory is replaced: await a gate to model a restore that is slow (a second `resume` of one session). */
  beforeRestore?: (ref: SessionRef) => Promise<void> | void;
  /** Makes `restore` refuse every snapshot (a changed CPU or device model). */
  incompatibleSnapshots?: boolean;
  /** What this double claims to be. Default: a plain process with the platform volume; a test of selection passes other descriptions. */
  descriptor?: EnvironmentDescriptor;
}

export class ReferenceEnvironment implements EnvironmentAdapter {
  readonly kind = "reference";
  /**
   * The closure floor per session and generation (round-11 review B1). Problem: the reference only DECLARED that its effects end with its executor, and
   * a test of a restart in one process (the old call still waiting on a gate) showed that a declaration proves nothing about a live executor: the
   * old command ran after `recover()` had called it `unknown`, and a sender who then resolved `effect_absent` got the effect twice. Premise: the
   * double must be a real boundary, so the scenarios test the host against an environment that refuses a closed command, not against one that promises to.
   */
  private readonly closed = new Map<string, number>();
  readonly applied: { tenantId: string; sessionId: string; action: InputAction; fence: Fence; seq: number }[] = [];
  readonly profiles = new Map<string, string>();
  readonly fences: { tenantId: string; sessionId: string; fence: Fence }[] = [];
  private live = new Map<string, Live>();
  private snaps = new Map<string, Live>();
  private n = 0;
  /** Issued observations: the session and the view each one showed. */
  private readonly seen = new Map<string, { session: string; view: number }>();

  constructor(private readonly opts: ReferenceOptions = {}) {}

  capabilities(): ReadonlySet<Capability> {
    return new Set(this.opts.capabilities ?? CAPABILITIES.filter((c) => c !== "attended-device" && (c !== "suspend" || this.opts.canSuspend !== false)));
  }

  descriptor(): EnvironmentDescriptor {
    return this.opts.descriptor ?? {
      family: "process",
      isolation: "process",
      dataPlacement: "platform-volume",
      lifecycle: { survivesHostUpdate: false, snapshots: this.opts.canSuspend !== false, executorReplaceable: false },
      reach: { network: "none", hostFilesystem: "none" },
    };
  }

  async start(s: { tenantId: string; sessionId: string; profileId: string; epoch: number }): Promise<void> {
    const prev = this.live.get(key(s));
    // A start never lowers the floor: a new incarnation of the application is still behind the same fence.
    this.live.set(key(s), { profileId: s.profileId, epoch: s.epoch, floor: prev?.floor ?? { epoch: 0, generation: 0 }, document: this.profiles.get(pkey(s.tenantId, s.profileId)) ?? "", frameDemand: false, running: true, view: ++this.n });
  }

  async stop(ref: SessionRef): Promise<void> {
    const l = this.live.get(key(ref));
    if (l) l.running = false;
  }

  async suspend(ref: SessionRef): Promise<{ snapshotRef: string } | null> {
    const l = this.live.get(key(ref));
    if (!l || this.opts.canSuspend === false) return null;
    const snap = `snap-${++this.n}`;
    this.snaps.set(`${ref.tenantId}\u0000${snap}`, structuredClone(l));
    l.running = false;
    return { snapshotRef: snap };
  }

  async restore(s: { tenantId: string; sessionId: string; snapshotRef: string; epoch: number }): Promise<RestoreResult> {
    await this.opts.beforeRestore?.(s);
    // A snapshot is looked up under the caller's tenant: another tenant's reference finds nothing.
    const snap = this.snaps.get(`${s.tenantId}\u0000${s.snapshotRef}`);
    if (!snap) return { ok: false, reason: "no_snapshot" };
    if (this.opts.incompatibleSnapshots) return { ok: false, reason: "incompatible_snapshot" };
    // The restored memory carries the fence it had when it was saved: an OLD one. The host raises it again right after; until then it accepts nothing.
    // Never lowers the floor, like `start`: the fence of the memory that is being replaced may be newer than the one the snapshot carried (round-13 review B2:
    // a late restore after a confirmed handover put the old floor back and let an old command through).
    const prev = this.live.get(key(s));
    const floor = prev ? raise(prev.floor, snap.floor) : snap.floor;
    this.live.set(key(s), { ...structuredClone(snap), floor, epoch: s.epoch, running: true, frameDemand: false, view: ++this.n });
    return { ok: true, continuity: "process" };
  }

  async fence(ref: SessionRef, fence: Fence): Promise<void> {
    await this.opts.beforeFence?.(ref, fence);
    this.fences.push({ ...ref, fence });
    const l = this.live.get(key(ref));
    if (l) l.floor = raise(l.floor, fence);
  }

  async closeCommands(ref: SessionRef, upTo: { generation: number; seq: number }): Promise<void> {
    const k = `${key(ref)}\u0000${upTo.generation}`;
    this.closed.set(k, Math.max(this.closed.get(k) ?? 0, upTo.seq));
  }

  async observe(ref: SessionRef): Promise<Observation> {
    const l = this.live.get(key(ref));
    if (!l || !l.running) throw new Error("not running");
    const observation = `view-${++this.n}`;
    this.seen.set(observation, { session: key(ref), view: l.view });
    return { observation, content: l.document };
  }

  /** The screen changes by itself (a dialog, a page load): no command, no change of owner. */
  change(ref: SessionRef, text: string): void {
    const l = this.live.get(key(ref));
    if (!l) return;
    l.document += text;
    l.view = ++this.n;
  }

  async apply(ref: SessionRef, c: { action: InputAction; fence: Fence; seq: number; observation?: string }): Promise<ApplyResult> {
    await this.opts.beforeApply?.(ref, c.action, c.fence);
    // Checked after the wait and in the same step as the effect: nothing can run between this test and the write below, so a command closed while it
    // waited is refused and a command that has started is not interrupted.
    if (c.seq <= (this.closed.get(`${key(ref)}\u0000${c.fence.generation}`) ?? 0)) return { ok: false, reason: "action_failed", detail: "closed by the host" };
    const l = this.live.get(key(ref));
    if (!l || !l.running) return { ok: false, reason: "action_failed", detail: "not running" };
    if (c.fence.epoch < l.floor.epoch || (c.fence.epoch === l.floor.epoch && c.fence.generation < l.floor.generation)) return { ok: false, reason: "stale_fence" };
    if (c.observation !== undefined) {
      const basis = this.seen.get(c.observation);
      if (basis?.session !== key(ref) || basis.view !== l.view) return { ok: false, reason: "stale_observation" };
    }
    l.floor = raise(l.floor, c.fence);
    this.applied.push({ ...ref, action: c.action, fence: c.fence, seq: c.seq });
    if (c.action.type === "text") {
      l.document += c.action.text;
      l.view = ++this.n;
    }
    if (c.action.type === "structured" && c.action.method === "save") this.profiles.set(pkey(ref.tenantId, l.profileId), l.document);
    return { ok: true };
  }

  async setFrameDemand(ref: SessionRef, wanted: boolean): Promise<void> {
    const l = this.live.get(key(ref));
    if (l) l.frameDemand = wanted;
  }

  // ---- test inspection ----------------------------------------------------------------------------------------------------------------------

  document(ref: SessionRef): string {
    return this.live.get(key(ref))?.document ?? "";
  }
  frameDemand(ref: SessionRef): boolean {
    return this.live.get(key(ref))?.frameDemand ?? false;
  }
  floor(ref: SessionRef): Fence | undefined {
    return this.live.get(key(ref))?.floor;
  }
  /** The saved document of a profile, by tenant. */
  profile(tenantId: string, profileId: string): string | undefined {
    return this.profiles.get(pkey(tenantId, profileId));
  }
}

function raise(a: Fence, b: Fence): Fence {
  return b.epoch > a.epoch || (b.epoch === a.epoch && b.generation > a.generation) ? b : a;
}

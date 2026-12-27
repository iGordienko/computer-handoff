// Author: Igor Gordienko
// One authenticated task on a local seat. The bridge exposes the returned handle,
// never the raw host, authority callbacks or native driver (PROTOCOL.md).
import { ComputerHost, DEFAULT_LEASE_MS, type HostOptions } from "./host.ts";
import type { EnvironmentAdapter, Fence, SessionRef } from "./adapter.ts";
import { negotiateVersion, type InputAction, type VersionRange, type CommandResult } from "./contract.ts";
import { ledgerKey } from "./store.ts";

// Nature: protocol - only this extension negotiates attach to a running personal profile.
export const ATTENDED_VERSION = { major: 1, minor: 1 } as const;
const versions = { min: ATTENDED_VERSION, max: ATTENDED_VERSION };
type Point = { x: number; y: number };
export type DeviceOperation =
  | Extract<InputAction, { type: "key" | "text" | "pointer" }>
  | { type: "activate"; app: string }
  | { type: "open-url"; app: string; url: string }
  | { type: "invoke"; handle: string }
  | { type: "tap"; at: Point }
  | { type: "swipe"; from: Point; to: Point };
export type Inventory = {
  source: string;
  coverage: "complete" | "partial" | "unknown";
  reason: string;
  apps: { id: string; name: string }[];
};
export type Surface = {
  app: string; window: string; revision: string;
  width: number; height: number; geometry: string;
};
type Field = "elements" | "text" | "frame";
type Content = {
  elements: { handle: string; role: string; label: string; secure?: boolean }[];
  text: string;
  frame: Uint8Array;
};
type Scope = SessionRef & { clientId: string; deviceId: string; profileId: string; purpose: string; destination: string };
type Target = { surface: Surface; observation: string; operation: DeviceOperation; authorization: string };
export interface DeviceAuthority {
  // Trusted integration checks both local use and the named disclosure destination.
  allows(scope: Scope, request: { inventory: true } | { app: string; field: Field | "control" }): boolean;
  // Atomically consume an exact trusted effect preview, or verify a matching standing right.
  // Return false for ambiguous effects. No asynchronous card wait inside dispatch.
  consume(scope: Scope, target: Target & Fence & { seq: number }): boolean;
}
export interface LocalDevice {
  placement: "phone" | "client-device";
  capabilities(): { fields: Field[]; actions: DeviceOperation["type"][]; limitations: string[] };
  inventory?(): Promise<Inventory>;
  // Null for a lock, an unidentifiable, mixed or protected surface. Geometry includes
  // orientation, scale and insets. Revision must change even on an A-B-A transition.
  foreground(): Surface | null;
  // Only scoped, locally filtered content. No raw display fallback.
  read: { [K in Field]?: (surface: Surface) => Content[K] | null };
  // Omit when takeover cannot be guaranteed. Claim atomically across bridges, show
  // the local stop control, and interrupt on touch, lock, revocation or disconnect.
  claim?(stop: () => void): {
    // Synchronous final boundary. Recheck surface and resolved destination here.
    // False means definite non-application. Never queue work beyond this call.
    dispatch(surface: Surface, operation: DeviceOperation): boolean;
    release(): void;
  } | null;
}
type Observed = { surface: Surface; ref: string; handles: Set<string> };
export function sameDeviceSurface(a: Surface, b: Surface | null) {
  return b && a.app === b.app && a.window === b.window && a.revision === b.revision &&
    a.geometry === b.geometry && a.width === b.width && a.height === b.height;
}
const nonempty = (s: unknown) => typeof s === "string" && s.length > 0;
function valid(op: DeviceOperation, seen: Observed) {
  const inside = (p: Point) => p && Number.isFinite(p.x) && Number.isFinite(p.y) &&
    p.x >= 0 && p.y >= 0 && p.x < seen.surface.width && p.y < seen.surface.height;
  switch (op.type) {
    case "activate": return nonempty(op.app);
    case "open-url": return nonempty(op.app) && nonempty(op.url) && URL.canParse(op.url);
    case "invoke": return seen.handles.has(op.handle);
    case "tap": return inside(op.at);
    case "swipe": return inside(op.from) && inside(op.to);
    case "pointer": return inside(op) && (op.kind === "wheel" ? Number.isFinite(op.dx) && Number.isFinite(op.dy)
      : ["move", "down", "up"].includes(op.kind) && (!op.button || ["left", "middle", "right"].includes(op.button)));
    case "key": return nonempty(op.code) && (op.kind === "down" || op.kind === "up");
    case "text": return typeof op.text === "string";
    default: return false;
  }
}

export async function attachDevice(
  identity: Scope, device: LocalDevice, authority: DeviceAuthority,
  options: Pick<HostOptions, "store" | "now" | "digestKey" | "leaseMs"> & { versions: VersionRange },
) {
  if (!negotiateVersion(versions, options.versions)) throw new Error("version_unsupported");
  const scope = Object.freeze({ ...identity });
  if (!nonempty(scope.deviceId) || !nonempty(scope.destination) || !nonempty(scope.purpose)) throw new Error("invalid scope");
  const { tenantId, sessionId, profileId, clientId } = scope;
  const now = options.now ?? Date.now;
  const lease = options.leaseMs ?? DEFAULT_LEASE_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline = Infinity;
  function watchLease(start: number) {
    if (!active) return;
    clearTimeout(timer);
    deadline = start + lease;
    timer = setTimeout(() => { void stop(); }, Math.max(0, deadline - now()));
    timer.unref();
  }
  let active = true;
  let seat: ReturnType<NonNullable<LocalDevice["claim"]>> = null;
  let seen: Observed | undefined;
  let fence: Fence | undefined;
  let generation: number | undefined;
  let acquiredApp: string | undefined;
  let unresolved: number | undefined;
  let closing: ReturnType<ComputerHost["stop"]> | undefined;
  function inhibit() {
    active = false;
    acquiredApp = undefined;
    clearTimeout(timer);
    seen = undefined;
    const held = seat;
    seat = null;
    held?.release();
  }
  function stop() {
    inhibit();
    return closing ??= host.stop(tenantId, sessionId);
  }
  function discover() {
    const caps = device.capabilities();
    return { version: ATTENDED_VERSION, coordinates: "viewport", inventory: active && !!device.inventory,
      fields: active ? caps.fields.filter(field => typeof device.read[field] === "function") : [], actions: active && device.claim ? [...caps.actions] : [],
      limitations: [...caps.limitations] };
  }
  const control = (app: string) => authority.allows(scope, { app, field: "control" });
  const adapter: EnvironmentAdapter = {
    kind: "attended-device",
    descriptor: () => ({
      family: device.placement === "phone" ? "phone-local" : "client-device",
      isolation: null, dataPlacement: device.placement,
      lifecycle: { survivesHostUpdate: true, snapshots: false, executorReplaceable: false },
      reach: { network: "unknown", hostFilesystem: "unknown" },
    }),
    // Stable transport capability keeps old receipts readable after local inhibition.
    capabilities: () => new Set(["attended-device"]),
    async start() {}, async stop() { inhibit(); }, async setFrameDemand() {},
    async suspend() { return null; }, async restore() { return { ok: false, reason: "no_snapshot" }; },
    async fence(_, next) {
      if (fence && next.generation <= fence.generation) return;
      seen = undefined;
      if (fence) inhibit();
      fence = next;
    },
    // The local contract has no detached executors. A throwing dispatch ends
    // synchronously and burns the observation before the ledger records unknown.
    async closeCommands() {},
    async apply(_, { action, fence: at, seq }) {
      if (action.type !== "device" || !action.operation || !discover().actions.includes(action.operation.type))
        return { ok: false, reason: "unsupported" };
      const snapshot = seen;
      const { operation, observation, authorization } = action;
      if (!active || !seat || !snapshot || snapshot.ref !== observation || unresolved !== undefined ||
          fence?.epoch !== at.epoch || fence.generation !== at.generation)
        return { ok: false, reason: "stale_fence" };
      const surface = snapshot.surface;
      const current = () => active && now() < deadline && seat && acquiredApp === surface.app && control(surface.app) &&
        (!("app" in operation) || control(operation.app)) && sameDeviceSurface(surface, device.foreground());
      if (!valid(operation, snapshot) || !nonempty(authorization) || !current() ||
          !authority.consume(scope, structuredClone({ ...at, seq, operation, observation, authorization, surface })) ||
          !current() || !seat || snapshot !== seen)
        return { ok: false, reason: "action_failed" };
      seen = undefined;
      watchLease(now());
      try {
        return seat.dispatch(surface, operation) ? { ok: true } : { ok: false, reason: "action_failed" };
      } catch {
        unresolved = seq;
        throw new Error("Check the effect before continuing");
      }
    },
  };
  const host = new ComputerHost({ ...options, versions, adapter });
  const created = await host.create({ tenantId, sessionId, profileId });
  if (!created.ok) throw new Error(created.reason);
  const joined = await host.attach({ ...scope, versions });
  if (!joined.ok) { await stop(); throw new Error(joined.reason); }

  return {
    discover, stop,
    async inventory(): Promise<Inventory> {
      const allowed = () => active && now() < deadline && authority.allows(scope, { inventory: true });
      if (!allowed()) throw new Error("not_permitted");
      if (!device.inventory) throw new Error("unsupported: use local app selection");
      const result = await device.inventory();
      if (!allowed()) throw new Error("revoked");
      return { source: result.source, coverage: result.coverage, reason: result.reason,
        apps: result.apps.map(({ id, name }) => ({ id, name })) };
    },
    async acquire(app: string) {
      if (!active || !nonempty(app) || !control(app) || device.foreground()?.app !== app) throw new Error("not_permitted");
      if (!discover().actions.length) throw new Error("unsupported: use person-operated input");
      if (seat) throw new Error("busy");
      seat = device.claim!(() => { void stop(); });
      if (!seat) throw new Error("held_by_other");
      try {
        if (!active) throw new Error("revoked");
        const started = now();
        const grant = await host.acquireInput({ ...scope, kind: "agent" });
        if (!grant.ok) throw new Error(grant.reason);
        if (!active || device.foreground()?.app !== app || !control(app)) throw new Error("revoked");
        acquiredApp = app;
        generation = grant.generation;
        watchLease(started);
        return generation;
      } catch (error) { await stop(); throw error; }
    },
    async renew() {
      if (!active || generation === undefined) throw new Error("not_owner");
      const started = now();
      const result = await host.renewInput({ ...scope, generation });
      if (result.ok) watchLease(started);
      else await stop();
      return result;
    },
    observe<K extends Field>(app: string, field: K) {
      const allowed = () => active && now() < deadline && authority.allows(scope, { app, field });
      if (!allowed()) throw new Error("not_permitted");
      if (!discover().fields.includes(field)) throw new Error("unsupported: select another observation field");
      const surface = structuredClone(device.foreground());
      if (!surface || surface.app !== app) throw new Error("unavailable_surface");
      const value = device.read[field]?.({ ...surface });
      if (value == null || !allowed() || !sameDeviceSurface(surface, device.foreground())) throw new Error("unavailable_surface");
      const handles = new Set<string>();
      const data = field === "elements" ? (value as Content["elements"]).filter(e => !e.secure).map(({ handle, role, label }) => {
        handles.add(handle);
        return { handle, role, label };
      }) : structuredClone(value);
      seen = { ref: crypto.randomUUID(), surface, handles };
      return { observation: seen.ref, width: surface.width, height: surface.height, data: data as Content[K] };
    },
    async act(seq: number, observation: string, authorization: string, operation: DeviceOperation): Promise<CommandResult> {
      if (generation === undefined) return { status: "rejected", reason: "not_owner" };
      return host.submit({ tenantId, sessionId, clientId, generation, seq,
        action: { type: "device", observation, authorization, operation: structuredClone(operation) } });
    },
    async receipt(seq: number) {
      if (generation === undefined) return null;
      const entry = await options.store.getLedger(tenantId, sessionId, ledgerKey(clientId, generation, seq));
      return entry?.state ?? null;
    },
    async reconcile(seq: number, outcome: "effect_observed" | "effect_absent", evidence: string) {
      if (!seen || seen.ref !== evidence || !active || now() >= deadline) throw new Error("fresh observation required");
      if (generation === undefined || unresolved !== seq) throw new Error("no unresolved effect");
      const resolved = await host.resolveCommand({ ...scope, generation, seq, outcome });
      if (resolved.ok) { unresolved = undefined; seen = undefined; }
      return resolved;
    },
  };
}

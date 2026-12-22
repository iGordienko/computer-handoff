// Author: Igor Gordienko
// Test harness shared by the SDK scenarios: a host over an in-memory store and the reference environment, with a clock the test moves by hand.
// Not exported from the package: a real adapter's own suite builds its own host and runs the same scenarios against it.
import type { InputAction, OwnerKind, VersionRange } from "./contract.ts";
import { ComputerHost } from "./host.ts";
import { MemorySessionStore, type SessionStore } from "./store.ts";
import { ReferenceEnvironment, type ReferenceOptions } from "./reference-environment.ts";

export const V1: VersionRange = { min: { major: 1, minor: 0 }, max: { major: 1, minor: 0 } };
export const T = "tenant-a";
export const S = "session-1";
/** The adapter-side address of the default session. */
export const R = { tenantId: T, sessionId: S };
export const LEASE = 1000;

/** Builds the store the next rigs run over. The host scenarios are defined once and run over every store (`host-scenarios.ts`). */
export type StoreFactory = (ledgerLimit?: number) => SessionStore;
let storeFactory: StoreFactory = (ledgerLimit) => new MemorySessionStore({ ledgerLimit });
export function useStore(f: StoreFactory): void {
  storeFactory = f;
}
export function makeStore(ledgerLimit?: number): SessionStore {
  return storeFactory(ledgerLimit);
}

export interface Rig {
  store: SessionStore;
  env: ReferenceEnvironment;
  host: ComputerHost;
  clock: { t: number };
  /** A second host over the same store: the reconnect path after a restart. */
  restart(): ComputerHost;
  attach(client: string, host?: ComputerHost, cursor?: { logId: string; lastSeq: number } | null): ReturnType<ComputerHost["attach"]>;
  /** Attach and acquire; returns the generation granted. */
  join(client: string, kind: OwnerKind, host?: ComputerHost): Promise<number>;
  send(client: string, generation: number, seq: number, action: InputAction, host?: ComputerHost): ReturnType<ComputerHost["submit"]>;
}

export async function rig(opts: ReferenceOptions & { leaseMs?: number; maxEvents?: number; ledgerLimit?: number; create?: boolean } = {}): Promise<Rig> {
  const store = makeStore(opts.ledgerLimit);
  const env = new ReferenceEnvironment(opts);
  const clock = { t: 10_000 };
  let n = 0;
  const make = () => new ComputerHost({ store, adapter: env, now: () => clock.t, leaseMs: opts.leaseMs ?? LEASE, maxEvents: opts.maxEvents, digestKey: "test-digest-key", newId: () => `log-${++n}` });
  const host = make();
  if (opts.create !== false) {
    const r = await host.create({ tenantId: T, sessionId: S, profileId: "profile-1" });
    if (!r.ok) throw new Error(`create failed: ${r.reason}`);
  }
  const self: Rig = {
    store,
    env,
    host,
    clock,
    restart: make,
    async attach(client, h = host, cursor = null) {
      return h.attach({ tenantId: T, sessionId: S, clientId: client, versions: V1, cursor });
    },
    async join(client, kind, h = host) {
      const a = await h.attach({ tenantId: T, sessionId: S, clientId: client, versions: V1 });
      if (!a.ok) throw new Error(`attach: ${a.reason}`);
      const g = await h.acquireInput({ tenantId: T, sessionId: S, clientId: client, kind });
      if (!g.ok) throw new Error(`acquire: ${g.reason}`);
      return g.generation;
    },
    send(client, generation, seq, action, h = host) {
      return h.submit({ tenantId: T, sessionId: S, clientId: client, generation, seq, action });
    },
  };
  return self;
}

export const text = (t: string): InputAction => ({ type: "text", text: t });
export const save: InputAction = { type: "structured", method: "save" };

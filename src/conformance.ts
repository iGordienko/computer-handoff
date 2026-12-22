// Author: Igor Gordienko
// The scenarios every environment adapter must pass before a client may rely on the contract.
// The scenarios use only the `EnvironmentAdapter` interface and the host: nothing here reads the reference environment's
// private state, so a container, a microVM or a Chrome adapter runs the same list unchanged.
//
// Motivation. The reference environment is a test double: passing its own tests proves the SDK's logic and nothing about a real environment. The
// protocol is not stable before two different implementations pass the same scenarios, and a suite only one implementation runs cannot
// show that. A suite that cannot fail is worth nothing either (test coverage), so `conformance.test.ts` also runs it against adapters that are
// broken on purpose and requires the named scenario to fail.
//
// A scenario that needs something the subject did not supply (a way to read the application's state) is reported as `skipped` WITH the reason: a
// silent skip would read as a pass (K6).
import type { ApplyResult, EnvironmentAdapter, Fence, SessionRef } from "./adapter.ts";
import { DATA_PLACEMENTS, ENVIRONMENT_KINDS, ISOLATION_LEVELS } from "./descriptor.ts";
import { CAPABILITIES, type InputAction } from "./contract.ts";
import { ComputerHost } from "./host.ts";
import { MemorySessionStore } from "./store.ts";

/** What an implementer gives the suite. */
export interface ConformanceSubject {
  readonly name: string;
  /** A fresh adapter with no sessions. Called once per scenario, so scenarios never share state. */
  create(): EnvironmentAdapter | Promise<EnvironmentAdapter>;
  /**
   * Reads what the application now shows for a session: the text typed since the last save. Optional: without it the scenarios about what survives a
   * restore or a reopen are skipped, not passed.
   */
  readDocument?(adapter: EnvironmentAdapter, ref: SessionRef): Promise<string> | string;
  /**
   * Changes what the application shows without any command (a dialog opens, a page loads). Optional: without it an adapter with `observation` has
   * the scenario about a changed screen skipped, not passed.
   */
  changeSurface?(adapter: EnvironmentAdapter, ref: SessionRef): Promise<void> | void;
}

export interface Scenario {
  readonly id: string;
  readonly title: string;
  /** What the subject must supply for this scenario to run; absent = nothing. */
  readonly needs?: "readDocument" | "changeSurface";
  run(subject: ConformanceSubject): Promise<void>;
}

export type Outcome = { id: string; title: string; status: "passed" | "failed" | "skipped"; detail?: string };

const SID = "conf-session";
const PROFILE = "conf-profile";
const TENANT = "conf-tenant";
const REF: SessionRef = { tenantId: TENANT, sessionId: SID };
const V1 = { min: { major: 1, minor: 0 }, max: { major: 1, minor: 0 } };
const KEYS: InputAction = { type: "text", text: "x" };

class Violation extends Error {}
function must(cond: unknown, what: string): asserts cond {
  if (!cond) throw new Violation(what);
}
function mustBe<T>(actual: T, expected: T, what: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Violation(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

async function started(subject: ConformanceSubject, epoch = 1): Promise<EnvironmentAdapter> {
  const a = await subject.create();
  await a.start({ ...REF, profileId: PROFILE, epoch });
  return a;
}
const fence = (epoch: number, generation: number): Fence => ({ epoch, generation });
const apply = (a: EnvironmentAdapter, f: Fence, action: InputAction = KEYS, seq = 1): Promise<ApplyResult> => a.apply(REF, { action, fence: f, seq });

/** The adapter wrapped so a scenario can count what reached it, delay it or make it fail, whatever the real environment is. */
interface Spy {
  adapter: EnvironmentAdapter;
  /** The adapter under test itself, for the subject's own reading of the application. */
  inner: EnvironmentAdapter;
  calls: { action: InputAction; fence: Fence }[];
  /** Runs before each apply reaches the real adapter. */
  before: ((action: InputAction, f: Fence) => Promise<void> | void) | null;
}
function spy(inner: EnvironmentAdapter): Spy {
  const s: Spy = { adapter: null as never, inner, calls: [], before: null };
  s.adapter = {
    get kind() {
      return inner.kind;
    },
    capabilities: () => inner.capabilities(),
    descriptor: () => inner.descriptor(),
    start: (x) => inner.start(x),
    stop: (id) => inner.stop(id),
    suspend: (id) => inner.suspend(id),
    restore: (x) => inner.restore(x),
    fence: (id, f) => inner.fence(id, f),
    setFrameDemand: (id, w) => inner.setFrameDemand(id, w),
    ...(inner.observe ? { observe: (id: SessionRef) => inner.observe!(id) } : {}),
    // Passed through: how an environment ends the commands of a lost executor is part of what the host relies on (recovery, an apply that threw).
    ...(inner.closeCommands ? { closeCommands: (id: SessionRef, upTo: { generation: number; seq: number }) => inner.closeCommands!(id, upTo) } : {}),
    get effectsEndWithExecutor() {
      return inner.effectsEndWithExecutor;
    },
    async apply(id, c) {
      await s.before?.(c.action, c.fence);
      const r = await inner.apply(id, c);
      if (r.ok) s.calls.push({ action: c.action, fence: c.fence });
      return r;
    },
  };
  return s;
}

async function hosted(subject: ConformanceSubject, opts: { wrap?: (s: Spy) => void } = {}) {
  const s = spy(await subject.create());
  opts.wrap?.(s);
  const clock = { t: 10_000 };
  let n = 0;
  const host = new ComputerHost({ store: new MemorySessionStore(), adapter: s.adapter, now: () => clock.t, leaseMs: 1000, newId: () => `conf-log-${++n}` });
  const made = await host.create({ tenantId: TENANT, sessionId: SID, profileId: PROFILE });
  must(made.ok, `host.create over this adapter failed: ${made.ok ? "" : made.reason}`);
  const join = async (client: string, kind: "agent" | "human") => {
    const at = await host.attach({ tenantId: TENANT, sessionId: SID, clientId: client, versions: V1 });
    must(at.ok, `attach: ${at.ok ? "" : at.reason}`);
    const g = await host.acquireInput({ tenantId: TENANT, sessionId: SID, clientId: client, kind });
    must(g.ok, `acquire: ${g.ok ? "" : g.reason}`);
    return g.ok ? g.generation : 0;
  };
  const send = (client: string, generation: number, seq: number, action: InputAction = KEYS, observation?: string) =>
    host.submit({ tenantId: TENANT, sessionId: SID, clientId: client, generation, seq, action, ...(observation === undefined ? {} : { observation }) });
  const look = async (client: string, generation: number) => {
    const o = await host.observe({ tenantId: TENANT, sessionId: SID, clientId: client, generation });
    must(o.ok, `observe: ${o.ok ? "" : o.reason}`);
    return o.ok ? o.observation : "";
  };
  return { s, host, clock, join, send, look };
}

/** Observation scenarios hold vacuously for an environment that does not claim the capability (`observation-declared` checks the claim). */
async function observing(subject: ConformanceSubject): Promise<boolean> {
  return (await subject.create()).capabilities().has("observation");
}
const view = async (a: EnvironmentAdapter, ref: SessionRef = REF) => (await a.observe!(ref)).observation;
const applySeen = (a: EnvironmentAdapter, observation: string, ref: SessionRef = REF) => a.apply(ref, { action: KEYS, fence: fence(1, 1), seq: 1, observation });
const STALE = { ok: false, reason: "stale_observation" } as const;

export const SCENARIOS: readonly Scenario[] = [
  {
    id: "capabilities",
    title: "an adapter names its capabilities from the contract's list, and says it can suspend only if it can",
    async run(subject) {
      const a = await started(subject);
      const caps = a.capabilities();
      must(caps.size > 0, "an adapter with no capability can do nothing");
      for (const c of caps) must((CAPABILITIES as readonly string[]).includes(c), `unknown capability ${c}`);
      const saved = await a.suspend(REF);
      if (caps.has("suspend")) must(saved !== null, "declares `suspend` but suspend() returned null");
      else must(saved === null, "does not declare `suspend` but suspend() returned a snapshot");
    },
  },
  {
    id: "fence-refuses-lower",
    title: "once told a fence, the adapter refuses a command made under a lower generation, on its own",
    async run(subject) {
      const a = await started(subject);
      await a.fence(REF, fence(1, 5));
      mustBe(await apply(a, fence(1, 4)), { ok: false, reason: "stale_fence" }, "generation 4 under floor 5");
      must((await apply(a, fence(1, 5))).ok, "the floor's own generation is accepted");
      must((await apply(a, fence(1, 6))).ok, "a higher generation is accepted");
    },
  },
  {
    id: "fence-never-lowered",
    title: "a lower fence told later does not lower the floor",
    async run(subject) {
      const a = await started(subject);
      await a.fence(REF, fence(1, 7));
      await a.fence(REF, fence(1, 3));
      mustBe(await apply(a, fence(1, 6)), { ok: false, reason: "stale_fence" }, "generation 6 after the floor 7 then a lower fence 3");
    },
  },
  {
    id: "fence-learned-from-commands",
    title: "a command made under a higher generation raises the floor: an older one arriving after it is refused",
    async run(subject) {
      const a = await started(subject);
      must((await apply(a, fence(1, 9))).ok, "generation 9 on a fresh floor");
      mustBe(await apply(a, fence(1, 8)), { ok: false, reason: "stale_fence" }, "generation 8 after 9 was seen");
    },
  },
  {
    id: "fence-epoch-first",
    title: "an older epoch is stale whatever its generation; a newer epoch wins with a smaller generation",
    async run(subject) {
      const a = await started(subject, 2);
      await a.fence(REF, fence(2, 4));
      mustBe(await apply(a, fence(1, 99)), { ok: false, reason: "stale_fence" }, "epoch 1 under floor epoch 2");
      must((await apply(a, fence(3, 1))).ok, "epoch 3 generation 1 is above epoch 2 generation 4");
    },
  },
  {
    id: "sessions-independent",
    title: "a fence told for one session does not touch another",
    async run(subject) {
      const a = await started(subject);
      await a.start({ tenantId: TENANT, sessionId: "conf-other", profileId: "conf-profile-2", epoch: 1 });
      await a.fence(REF, fence(1, 50));
      const r = await a.apply({ tenantId: TENANT, sessionId: "conf-other" }, { action: KEYS, fence: fence(1, 1), seq: 1 });
      must(r.ok, `the other session refused a command under another session's floor: ${JSON.stringify(r)}`);
    },
  },
  {
    id: "descriptor-honest",
    title: "the descriptor is well formed and agrees with the capabilities (a snapshot claim means `suspend`, and the reverse)",
    async run(subject) {
      const a = await started(subject);
      const d = a.descriptor();
      must((ENVIRONMENT_KINDS as readonly string[]).includes(d.family), `unknown family ${d.family}`);
      must(d.isolation === null || (ISOLATION_LEVELS as readonly string[]).includes(d.isolation), `unknown isolation ${d.isolation}`);
      must((DATA_PLACEMENTS as readonly string[]).includes(d.dataPlacement), `unknown data placement ${d.dataPlacement}`);
      mustBe(d.lifecycle.snapshots, a.capabilities().has("suspend"), "descriptor.snapshots against the `suspend` capability");
      // An environment on the person's own hardware has no place on the isolation scale: claiming one would be passing one off as another.
      if (d.dataPlacement === "client-device" || d.dataPlacement === "phone") must(d.isolation === null, "a person's own device claims an isolation level");
      mustBe(JSON.stringify(a.descriptor()), JSON.stringify(d), "a descriptor read twice");
    },
  },
  {
    id: "tenants-independent",
    title: "the same session and profile ids in two tenants are two sessions: fences, snapshots and saved data never cross",
    async run(subject) {
      const a = await started(subject);
      const other: SessionRef = { tenantId: "conf-tenant-2", sessionId: SID };
      await a.start({ ...other, profileId: PROFILE, epoch: 1 });
      await a.fence(REF, fence(1, 50));
      const r = await a.apply(other, { action: KEYS, fence: fence(1, 1), seq: 1 });
      must(r.ok, `a tenant's fence reached another tenant's session with the same ids: ${JSON.stringify(r)}`);
      if (a.capabilities().has("suspend")) {
        const saved = await a.suspend(REF);
        must(saved !== null, "suspend");
        const stolen = await a.restore({ ...other, snapshotRef: saved.snapshotRef, epoch: 2 });
        mustBe(stolen, { ok: false, reason: "no_snapshot" }, "another tenant restoring this tenant's snapshot reference");
      }
    },
  },
  {
    id: "stopped-never-applies",
    title: "a stopped session never reports a command as applied; stopping twice is harmless",
    async run(subject) {
      const a = await started(subject);
      await a.stop(REF);
      await a.stop(REF);
      const r = await apply(a, fence(1, 1));
      must(!r.ok, "a stopped session reported ok:true for a command");
    },
  },
  {
    id: "start-keeps-floor",
    title: "starting the application again does not lower the fence the session already had",
    async run(subject) {
      const a = await started(subject);
      await a.fence(REF, fence(1, 8));
      await a.stop(REF);
      await a.start({ ...REF, profileId: PROFILE, epoch: 2 });
      mustBe(await apply(a, fence(1, 7)), { ok: false, reason: "stale_fence" }, "an old-epoch command after a restart");
    },
  },
  {
    id: "unsupported-is-explicit",
    title: "an action needing a capability the adapter lacks is refused by the host as `unsupported`, never dropped",
    async run(subject) {
      const probe = await subject.create();
      const missing = CAPABILITIES.find((c) => !probe.capabilities().has(c) && ["clipboard", "resize", "pointer", "keyboard"].includes(c));
      if (!missing) return; // an adapter with every input capability has nothing to refuse: the scenario holds vacuously
      const action: InputAction =
        missing === "clipboard" ? { type: "clipboard-set", text: "c" } : missing === "resize" ? { type: "resize", width: 800, height: 600 } : missing === "pointer" ? { type: "pointer", kind: "move", x: 1, y: 1 } : { type: "key", kind: "down", code: "KeyA" };
      const h = await hosted(subject);
      const g = await h.join("agent", "agent");
      const r = await h.send("agent", g, 1, action);
      mustBe(r, { status: "rejected", reason: "unsupported" }, `${missing} command`);
      mustBe(h.s.calls.length, 0, "commands that reached the adapter");
    },
  },
  {
    id: "suspend-restore",
    title: "restore of an unknown snapshot is refused; of a real one it reports `process` or `reopened`; the session is refenced afterwards",
    async run(subject) {
      const a = await started(subject);
      mustBe(await a.restore({ ...REF, snapshotRef: "conf-no-such-snapshot", epoch: 2 }), { ok: false, reason: "no_snapshot" }, "unknown snapshot");
      await a.fence(REF, fence(1, 5));
      const saved = await a.suspend(REF);
      if (!saved) return; // cannot sleep: nothing to restore, `capabilities` checks the declaration
      await a.fence(REF, fence(1, 7));
      const r = await a.restore({ ...REF, snapshotRef: saved.snapshotRef, epoch: 2 });
      must(r.ok, `restoring the adapter's own snapshot failed: ${r.ok ? "" : r.reason}`);
      must(r.ok && (r.continuity === "process" || r.continuity === "reopened"), "continuity must be `process` or `reopened`");
      // A snapshot carries the fence it had when it was saved. The host tells the adapter the current one right after a restore.
      await a.fence(REF, fence(2, 7));
      mustBe(await apply(a, fence(2, 6)), { ok: false, reason: "stale_fence" }, "an old generation after restore and refence");
    },
  },
  {
    id: "observation-declared",
    title: "an adapter declares `observation` exactly when it can issue one",
    async run(subject) {
      const a = await started(subject);
      mustBe(typeof a.observe === "function", a.capabilities().has("observation"), "`observe` against the `observation` capability");
    },
  },
  {
    id: "observation-at-the-effect",
    title: "a command on a current view applies; one naming a view never issued, or another session's, is refused by the adapter",
    async run(subject) {
      if (!(await observing(subject))) return;
      const a = await started(subject);
      const other: SessionRef = { tenantId: TENANT, sessionId: "conf-other" };
      await a.start({ ...other, profileId: "conf-profile-2", epoch: 1 });
      mustBe(await applySeen(a, "conf-never-issued"), STALE, "a reference the adapter never issued");
      mustBe(await applySeen(a, await view(a, other)), STALE, "another session's view");
      must((await applySeen(a, await view(a))).ok, "a command on the current view");
    },
  },
  {
    id: "observation-screen-change",
    title: "after the screen changes with no change of owner, a command on the old view is refused",
    needs: "changeSurface",
    async run(subject) {
      if (!(await observing(subject))) return;
      const a = await started(subject);
      const old = await view(a);
      await subject.changeSurface!(a, REF);
      mustBe(await applySeen(a, old), STALE, "a command computed from the screen before the change");
      must((await applySeen(a, await view(a))).ok, "a command on a fresh view");
    },
  },
  {
    id: "host-observation-after-regrant",
    title: "through the host: after takeover, release and a new grant, a NEW command on the old view never reaches the application",
    async run(subject) {
      if (!(await observing(subject))) return;
      const h = await hosted(subject);
      const g1 = await h.join("agent", "agent");
      const old = await h.look("agent", g1);
      const g2 = await h.join("person", "human");
      must((await h.host.releaseInput({ tenantId: TENANT, sessionId: SID, clientId: "person", generation: g2 })).ok, "release");
      const g3 = await h.join("agent", "agent");
      const late = await h.send("agent", g3, 1, KEYS, old);
      must(late.status === "rejected" && late.reason === "stale_observation", `a command on the view from before the takeover: ${JSON.stringify(late)}`);
      mustBe(h.s.calls.length, 0, "commands that reached the application");
      mustBe((await h.send("agent", g3, 2, KEYS, await h.look("agent", g3))).status, "applied", "after observing again");
    },
  },
  {
    id: "host-observation-receipt",
    title: "through the host: a retry of an applied command is answered from the receipt after its view and its grant are gone",
    async run(subject) {
      if (!(await observing(subject))) return;
      const h = await hosted(subject);
      const g = await h.join("agent", "agent");
      const seen = await h.look("agent", g);
      mustBe((await h.send("agent", g, 1, KEYS, seen)).status, "applied", "first");
      await h.join("person", "human");
      const again = await h.send("agent", g, 1, KEYS, seen);
      must(again.status === "applied" && again.replayed, `retry: ${JSON.stringify(again)}`);
      mustBe(h.s.calls.length, 1, "effects");
    },
  },
  {
    id: "frame-demand",
    title: "frame demand can be switched on and off repeatedly without failing",
    async run(subject) {
      const a = await started(subject);
      await a.setFrameDemand(REF, true);
      await a.setFrameDemand(REF, true);
      await a.setFrameDemand(REF, false);
      await a.setFrameDemand(REF, false);
    },
  },
  {
    id: "host-takeover-stale",
    title: "through the host: after a person takes over, the agent's late command never reaches the application",
    async run(subject) {
      const h = await hosted(subject);
      const g1 = await h.join("agent", "agent");
      mustBe((await h.send("agent", g1, 1)).status, "applied", "first command");
      const g2 = await h.join("person", "human");
      must(g2 > g1, "a takeover raises the generation");
      mustBe(await h.send("agent", g1, 2), { status: "rejected", reason: "stale_generation" }, "late command of the old owner");
      mustBe(h.s.calls.length, 1, "commands that reached the adapter");
    },
  },
  {
    id: "host-waiting-command-fenced",
    title: "through the host: a command that passed the host and waits is refused by the adapter's own fence after a takeover",
    async run(subject) {
      let release!: () => void;
      const gate = new Promise<void>((res) => (release = res));
      let armed = false;
      const h = await hosted(subject, {
        wrap(s) {
          s.before = async () => {
            if (armed) await gate;
          };
        },
      });
      const g1 = await h.join("agent", "agent");
      armed = true;
      const waiting = h.send("agent", g1, 1);
      await new Promise((r) => setTimeout(r, 5));
      await h.join("person", "human");
      armed = false;
      release();
      const r = await waiting;
      must(r.status !== "applied", `the late command was applied after a takeover: ${JSON.stringify(r)}`);
      mustBe(h.s.calls.length, 0, "commands that reached the application");
    },
  },
  {
    id: "host-duplicate-once",
    title: "through the host: a repeated command is answered from the record and applied once",
    async run(subject) {
      const h = await hosted(subject);
      const g = await h.join("agent", "agent");
      const first = await h.send("agent", g, 1);
      const again = await h.send("agent", g, 1);
      mustBe(first.status, "applied", "first");
      mustBe(again.status, "applied", "the repeat returns the recorded outcome");
      mustBe(h.s.calls.length, 1, "effects");
    },
  },
  {
    id: "host-unknown-not-retried",
    title: "through the host: an adapter that throws mid-command leaves the effect `unknown` and the host sends nothing again",
    async run(subject) {
      let armed = true;
      const h = await hosted(subject, {
        wrap(s) {
          s.before = () => {
            if (armed) {
              armed = false;
              throw new Error("link lost");
            }
          };
        },
      });
      const g = await h.join("agent", "agent");
      const r1 = await h.send("agent", g, 1);
      mustBe(r1.status, "unknown", "the command whose answer was lost");
      const r2 = await h.send("agent", g, 1);
      mustBe(r2.status, "unknown", "the same key asked again");
      mustBe(h.s.calls.length, 0, "commands that reached the application after the failure");
    },
  },
  {
    id: "lost-executor-is-closable-or-declared",
    title: "an adapter either closes the commands of a lost executor (`closeCommands`) or declares that its effects end with the executor",
    async run(subject) {
      const a = await started(subject);
      must(typeof a.closeCommands === "function" || a.effectsEndWithExecutor === true, "neither `closeCommands` nor `effectsEndWithExecutor`: the host cannot call a lost command `unknown` and leaves it accepted for ever");
    },
  },
  {
    id: "host-restore-no-owner",
    title: "through the host: a restore starts with no owner at a higher generation, and the previous owner's command is refused",
    async run(subject) {
      const probe = await subject.create();
      if (!probe.capabilities().has("suspend")) return; // an adapter that cannot sleep has no restore to check
      const h = await hosted(subject);
      const g = await h.join("agent", "agent");
      mustBe((await h.send("agent", g, 1)).status, "applied", "before suspend");
      must((await h.host.suspend(TENANT, SID)).ok, "suspend");
      const resumed = await h.host.resume(TENANT, SID);
      must(resumed.ok, `resume: ${resumed.ok ? "" : resumed.reason}`);
      const late = await h.send("agent", g, 2);
      must(late.status === "rejected", `the old owner wrote after a restore: ${JSON.stringify(late)}`);
      const g2 = await h.join("agent", "agent");
      must(g2 > g, "the new grant is at a higher generation");
      mustBe((await h.send("agent", g2, 1)).status, "applied", "the new owner after the restore");
    },
  },
  {
    id: "typed-state-survives-restore",
    title: "what was typed and not saved survives a process restore, and is gone after a reopen from the saved profile",
    needs: "readDocument",
    async run(subject) {
      const read = subject.readDocument!;
      const probe = await subject.create();
      if (!probe.capabilities().has("suspend")) return;
      const h = await hosted(subject);
      const g = await h.join("agent", "agent");
      await h.send("agent", g, 1, { type: "text", text: "draft" });
      mustBe(await read(h.s.inner, REF), "draft", "text before suspend");
      must((await h.host.suspend(TENANT, SID)).ok, "suspend");
      const r = await h.host.resume(TENANT, SID);
      must(r.ok, "resume");
      if (r.ok && r.continuity === "process") mustBe(await read(h.s.inner, REF), "draft", "unsaved text after a process restore");
      if (r.ok && r.continuity === "reopened") mustBe(await read(h.s.inner, REF), "", "unsaved text after a reopen");
    },
  },
];

/** Runs every scenario against the subject and reports each outcome. Never throws for a scenario's failure. */
export async function runConformance(subject: ConformanceSubject, only?: readonly string[]): Promise<Outcome[]> {
  const out: Outcome[] = [];
  for (const sc of SCENARIOS) {
    if (only && !only.includes(sc.id)) continue;
    if (sc.needs && !subject[sc.needs]) {
      out.push({ id: sc.id, title: sc.title, status: "skipped", detail: `the subject supplies no ${sc.needs}` });
      continue;
    }
    try {
      await sc.run(subject);
      out.push({ id: sc.id, title: sc.title, status: "passed" });
    } catch (e) {
      out.push({ id: sc.id, title: sc.title, status: "failed", detail: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

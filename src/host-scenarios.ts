// Author: Igor Gordienko
// Scenarios for the session host, defined once and run over every store (the memory store and the SQLite one must give the same answers): stale commands, input ownership, reconnect, restore. Each test names the failure it prevents
// (PROTOCOL.md; PROTOCOL.md).
import { beforeEach, describe, expect, test } from "bun:test";
import { LEASE, R, S, T, V1, makeStore, rig, save, text, useStore, type StoreFactory } from "./harness.ts";
import type { EnvironmentDescriptor } from "./descriptor.ts";
import { ComputerHost } from "./host.ts";
import { ledgerKey } from "./store.ts";
import { ReferenceEnvironment } from "./reference-environment.ts";
import type { SessionStore } from "./store.ts";

/** Registers every host scenario under `label`, each over the store `factory` builds. */
export function defineHostScenarios(label: string, factory: StoreFactory): void {
  describe(label, () => {
    beforeEach(() => useStore(factory));
    describe("the view a command was computed from", () => {
      const look = async (r: Awaited<ReturnType<typeof rig>>, client: string, generation: number) => {
        const o = await r.host.observe({ ...R, clientId: client, generation });
        if (!o.ok) throw new Error(`observe: ${o.reason}`);
        return o;
      };
      const act = (r: Awaited<ReturnType<typeof rig>>, generation: number, seq: number, t: string, observation?: string, host = r.host) =>
        host.submit({ ...R, clientId: "agent", generation, seq, action: text(t), ...(observation === undefined ? {} : { observation }) });

      test("takeover, release, a new grant: a new command on the old view is refused; the current generation alone does not vouch for it", async () => {
        const r = await rig();
        const g1 = await r.join("agent", "agent");
        const old = await look(r, "agent", g1);
        const gh = await r.join("person", "human");
        await r.host.releaseInput({ ...R, clientId: "person", generation: gh });
        const g3 = await r.join("agent", "agent");
        expect(await act(r, g3, 1, "x", old.observation)).toMatchObject({ status: "rejected", reason: "stale_observation" });
        expect(r.env.applied).toHaveLength(0);
        // Refused before acceptance: the sequence is not spent.
        expect((await act(r, g3, 1, "y", (await look(r, "agent", g3)).observation)).status).toBe("applied");
      });

      test("the screen changes under the same owner: the environment refuses the old view at the effect, and a retry stays refused", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        const old = await look(r, "agent", g);
        r.env.change(R, "[dialog]");
        const refused = await act(r, g, 1, "x", old.observation);
        expect(refused).toMatchObject({ status: "rejected", reason: "stale_observation" });
        expect(await act(r, g, 1, "x", old.observation)).toMatchObject({ status: "rejected", reason: "stale_observation" });
        expect(r.env.document(R)).toBe("[dialog]");
        const fresh = await look(r, "agent", g);
        expect(fresh.content).toBe("[dialog]");
        expect((await act(r, g, 2, "x", fresh.observation)).status).toBe("applied");
      });

      test("a retry of an applied command answers from the receipt, across a host restart; another view under the same key is a conflict", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        const seen = await look(r, "agent", g);
        expect((await act(r, g, 1, "a", seen.observation)).status).toBe("applied");
        const host = r.restart();
        await r.attach("agent", host);
        expect(await act(r, g, 1, "a", seen.observation, host)).toMatchObject({ status: "applied", replayed: true });
        expect(await act(r, g, 1, "a", undefined, host)).toMatchObject({ status: "rejected", reason: "duplicate_conflict" });
        expect(r.env.document(R)).toBe("a");
      });

      test("only the owner observes; a reference is not valid for another client or session, or after being altered", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        await r.attach("watcher");
        expect(await r.host.observe({ ...R, clientId: "watcher", generation: g })).toMatchObject({ ok: false, reason: "not_owner" });
        const seen = await look(r, "agent", g);
        expect(await act(r, g, 1, "a", `0${seen.observation}`)).toMatchObject({ status: "rejected", reason: "stale_observation" });
        expect(await act(r, g, 1, "a", "view-1")).toMatchObject({ status: "rejected", reason: "stale_observation" });
        const t = await r.host.transferInput({ ...R, clientId: "agent", generation: g, to: { kind: "agent", clientId: "watcher" } });
        if (!t.ok) throw new Error(t.reason);
        expect(await r.host.submit({ ...R, clientId: "watcher", generation: t.generation, seq: 1, action: text("a"), observation: seen.observation })).toMatchObject({ status: "rejected", reason: "stale_observation" });
        expect(r.env.applied).toHaveLength(0);
      });

      test("a client whose right to see the screen is withdrawn gets no view", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        await r.host.restrictClient(T, S, "agent", ["frames"]);
        expect(await r.host.observe({ ...R, clientId: "agent", generation: g })).toMatchObject({ ok: false, reason: "not_permitted" });
      });

      test("an environment without the capability refuses a command that names a view instead of applying it unchecked", async () => {
        const r = await rig({ capabilities: ["keyboard"] });
        const g = await r.join("agent", "agent");
        expect(await r.host.observe({ ...R, clientId: "agent", generation: g })).toMatchObject({ ok: false, reason: "unsupported" });
        expect(await act(r, g, 1, "a", "anything")).toMatchObject({ status: "rejected", reason: "unsupported" });
        expect(() => new ComputerHost({ store: r.store, adapter: r.env, requireObservation: true })).toThrow("requireObservation");
      });

      test("a host that requires a view refuses an agent's command without one; a person types as before", async () => {
        const env = new ReferenceEnvironment();
        const host = new ComputerHost({ store: makeStore(), adapter: env, requireObservation: true });
        await host.create({ ...R, profileId: "p" });
        const join = async (clientId: string, kind: "agent" | "human") => {
          await host.attach({ ...R, clientId, versions: V1 });
          const g = await host.acquireInput({ ...R, clientId, kind });
          if (!g.ok) throw new Error(g.reason);
          return g.generation;
        };
        const g = await join("agent", "agent");
        expect(await host.submit({ ...R, clientId: "agent", generation: g, seq: 1, action: text("a") })).toMatchObject({ status: "rejected", reason: "observation_required" });
        const gh = await join("person", "human");
        expect((await host.submit({ ...R, clientId: "person", generation: gh, seq: 1, action: text("b") })).status).toBe("applied");
      });
    });

    describe("stale commands", () => {
      test("a person takes over: the agent's command of the old generation is refused and nothing reaches the application", async () => {
        const r = await rig();
        const g1 = await r.join("agent", "agent");
        expect((await r.send("agent", g1, 1, text("a"))).status).toBe("applied");
        const g2 = await r.join("person", "human");
        expect(g2).toBe(g1 + 1);
        const late = await r.send("agent", g1, 2, text("b"));
        expect(late).toEqual({ status: "rejected", reason: "stale_generation" });
        expect(r.env.document(R)).toBe("a");
        expect(r.env.applied).toHaveLength(1);
      });

      test("the agent cannot take the session back from a person; the person hands it over and a new generation starts", async () => {
        const r = await rig();
        await r.join("agent", "agent");
        const gh = await r.join("person", "human");
        const back = await r.host.acquireInput({ tenantId: T, sessionId: S, clientId: "agent", kind: "agent" });
        expect(back).toEqual({ ok: false, reason: "held_by_human" });
        const t = await r.host.transferInput({ tenantId: T, sessionId: S, clientId: "person", generation: gh, to: { kind: "agent", clientId: "agent" } });
        expect(t).toMatchObject({ ok: true, generation: gh + 1 });
        expect((await r.send("person", gh, 1, text("x"))).status).toBe("rejected");
        expect((await r.send("agent", gh + 1, 1, text("y"))).status).toBe("applied");
      });

      test("a command made under a generation the client never held is refused as future", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        expect(await r.send("agent", g + 5, 1, text("a"))).toEqual({ status: "rejected", reason: "future_generation" });
      });

      test("a client that is not the owner cannot write even with the current generation", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        await r.attach("watcher");
        expect(await r.send("watcher", g, 1, text("a"))).toEqual({ status: "rejected", reason: "not_owner" });
      });

      test("after release the old generation is refused", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        await r.host.releaseInput({ tenantId: T, sessionId: S, clientId: "agent", generation: g });
        expect(await r.send("agent", g, 1, text("a"))).toEqual({ status: "rejected", reason: "stale_generation" });
      });

      test("a command that passed the host and waits in the environment is refused by the environment's own fence after a takeover", async () => {
        let release!: () => void;
        const gate = new Promise<void>((res) => (release = res));
        let held = false;
        const r = await rig({
          beforeApply: async () => {
            if (!held) {
              held = true;
              await gate;
            }
          },
        });
        const g1 = await r.join("agent", "agent");
        const inFlight = r.send("agent", g1, 1, text("late"));
        await new Promise((res) => setTimeout(res, 5));
        const g2 = await r.join("person", "human");
        expect(g2).toBe(g1 + 1);
        release();
        const res = await inFlight;
        expect(res).toEqual({ status: "rejected", reason: "stale_generation" });
        expect(r.env.document(R)).toBe("");
        expect(r.env.applied).toHaveLength(0);
      });

      test("the lease lapses without a heartbeat: the next caller finds no owner and the old generation is dead", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        r.clock.t += LEASE + 1;
        expect(await r.send("agent", g, 1, text("a"))).toEqual({ status: "rejected", reason: "stale_generation" });
        const again = await r.join("agent", "agent");
        expect(again).toBeGreaterThan(g);
      });

      test("a heartbeat and a command each extend the lease", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        r.clock.t += LEASE - 1;
        expect(await r.host.renewInput({ tenantId: T, sessionId: S, clientId: "agent", generation: g })).toEqual({ ok: true });
        r.clock.t += LEASE - 1;
        expect((await r.send("agent", g, 1, text("a"))).status).toBe("applied");
        r.clock.t += LEASE - 1;
        expect((await r.send("agent", g, 2, text("b"))).status).toBe("applied");
      });

      test("an owner re-acquiring keeps its generation, so its commands in flight stay valid", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        const again = await r.host.acquireInput({ tenantId: T, sessionId: S, clientId: "agent", kind: "agent" });
        expect(again).toMatchObject({ ok: true, generation: g });
      });
    });

    describe("duplicates and sequence", () => {
      test("a repeated command returns the recorded receipt and has no second effect", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        const first = await r.send("agent", g, 1, text("once"));
        const again = await r.send("agent", g, 1, text("once"));
        expect(first).toMatchObject({ status: "applied", replayed: false });
        expect(again).toMatchObject({ status: "applied", replayed: true });
        expect(again.status === "applied" && first.status === "applied" && again.receipt).toEqual(first.status === "applied" && first.receipt);
        expect(r.env.document(R)).toBe("once");
        expect(r.env.applied).toHaveLength(1);
      });

      test("the same key with other content is a conflict, not a replay", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        await r.send("agent", g, 1, text("abc"));
        expect(await r.send("agent", g, 1, { type: "key", kind: "down", code: "Enter" })).toEqual({ status: "rejected", reason: "duplicate_conflict" });
        expect(r.env.applied).toHaveLength(1);
      });

      test("another client cannot read or block a command by guessing its generation and sequence", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        await r.attach("other");
        const probe = await r.send("other", g, 1, text("abc"));
        expect(probe).toEqual({ status: "rejected", reason: "not_owner" });
        expect((await r.send("agent", g, 1, text("abc"))).status).toBe("applied");
      });

      test("a sequence at or below the mark with no record is refused, never applied", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        await r.send("agent", g, 5, text("a"));
        expect(await r.send("agent", g, 3, text("b"))).toEqual({ status: "rejected", reason: "stale_sequence" });
        expect(r.env.document(R)).toBe("a");
      });

      test("a rejected command leaves no ledger entry: the same key can be sent again once it is valid", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        await r.send("agent", g, 5, text("a"));
        await r.send("agent", g, 3, text("b"));
        expect(await r.store.listLedger(T, S, "accepted")).toHaveLength(0);
        expect((await r.send("agent", g, 6, text("c"))).status).toBe("applied");
      });

      test("pruning old ledger entries cannot let an old sequence run again", async () => {
        const r = await rig({ ledgerLimit: 2 });
        const g = await r.join("agent", "agent");
        for (let i = 1; i <= 6; i++) await r.send("agent", g, i, text(String(i)));
        const replay = await r.send("agent", g, 1, text("1"));
        expect(replay.status).toBe("rejected");
        expect(r.env.document(R)).toBe("123456");
      });

      test("two copies of one command arriving together apply once; the loser is told it is pending or replayed", async () => {
        let release!: () => void;
        const gate = new Promise<void>((res) => (release = res));
        const r = await rig({ beforeApply: () => gate });
        const g = await r.join("agent", "agent");
        const a = r.send("agent", g, 1, text("x"));
        await new Promise((res) => setTimeout(res, 5));
        const b = await r.send("agent", g, 1, text("x"));
        expect(b).toEqual({ status: "pending", generation: g, seq: 1 });
        release();
        expect((await a).status).toBe("applied");
        expect(r.env.applied).toHaveLength(1);
      });
    });

    describe("unknown outcomes", () => {
      test("an environment that fails mid-call leaves the command unknown, and it is never retried by the host", async () => {
        let calls = 0;
        const r = await rig({
          beforeApply: () => {
            calls++;
            throw new Error("link dropped");
          },
        });
        const g = await r.join("agent", "agent");
        const res = await r.send("agent", g, 1, text("pay"));
        expect(res).toEqual({ status: "unknown", generation: g, seq: 1 });
        expect(await r.send("agent", g, 1, text("pay"))).toEqual({ status: "unknown", generation: g, seq: 1 });
        expect(calls).toBe(1);
      });

      test("a crash between acceptance and the environment's answer: recover turns accepted into unknown, and a new host does not re-send", async () => {
        let release!: () => void;
        const gate = new Promise<void>((res) => (release = res));
        const r = await rig({ beforeApply: () => gate });
        const g = await r.join("agent", "agent");
        void r.send("agent", g, 1, text("x")); // the old host is lost mid-call
        await new Promise((res) => setTimeout(res, 5));
        const next = r.restart();
        const rec = await next.recover();
        expect(rec.unknown).toHaveLength(1);
        await r.attach("agent", next);
        expect(await r.send("agent", g, 1, text("x"), next)).toEqual({ status: "unknown", generation: g, seq: 1 });
        release();
      });

      // Round-9 review H1. Problem: an executor that stalled after the host accepted a command was still alive when recovery called the command unknown;
      // the sender resolved it as absent, sent a new sequence, and the stalled executor then applied the old one. And the late answer of the old call
      // overwrote the closed record. Premise: only the environment can say that no executor can still run a command, so recovery asks it first, once per
      // generation up to the highest accepted sequence, and a settlement replaces only the state it names.
      test("recovery closes the accepted commands in the environment before it calls them unknown; the old call's late answer overwrites nothing", async () => {
        let release!: () => void;
        const gate = new Promise<void>((res) => (release = res));
        const r = await rig({ beforeApply: () => gate });
        const closed: { generation: number; seq: number }[] = [];
        (r.env as unknown as { closeCommands: (ref: unknown, upTo: { generation: number; seq: number }) => Promise<void> }).closeCommands = async (_ref, upTo) => { closed.push(upTo); };
        const g = await r.join("agent", "agent");
        const old = r.send("agent", g, 1, text("x")); // the old host is stalled inside the environment
        await new Promise((res) => setTimeout(res, 5));
        const next = r.restart();
        const rec = await next.recover();
        expect(rec.unknown).toHaveLength(1);
        expect(rec.unclosed).toEqual([]);
        expect(closed).toHaveLength(1);
        expect(closed[0]).toEqual({ generation: g, seq: 1 }); // by generation only: a generation number is never reused, so an epoch cannot be missed
        expect(await r.host.resolveCommand({ tenantId: T, sessionId: S, clientId: "agent", generation: g, seq: 1, outcome: "effect_absent" })).toEqual({ ok: true });
        release();
        expect(await old).toEqual({ status: "unknown", generation: g, seq: 1 }); // the closed record is the truth, whatever the old call saw
        await r.attach("agent", next);
        expect(await r.send("agent", g, 1, text("x"), next)).toMatchObject({ status: "rejected", detail: "recorded as not applied" });
      });

      test("an environment that cannot close a generation leaves its commands accepted and reports them: they are not called unknown", async () => {
        const r = await rig({ beforeApply: () => new Promise<void>(() => {}) });
        (r.env as unknown as { closeCommands: () => Promise<void> }).closeCommands = async () => { throw new Error("no lock"); };
        const g = await r.join("agent", "agent");
        void r.send("agent", g, 1, text("x"));
        await new Promise((res) => setTimeout(res, 5));
        const rec = await r.restart().recover();
        expect(rec.unknown).toEqual([]);
        expect(rec.unclosed).toHaveLength(1);
        expect(await r.store.listLedger(T, S, "accepted")).toHaveLength(1);
      });

      // Round-10 review B1. Problem: a second `acquireInput` by the same new owner saw «no change» and returned its grant while the first call's fence was
      // still running, so its commands could start before the old owner's input was ended; `owner_changed` was also published before the fence finished.
      // Premise: a grant is a promise that the old holder can no longer write.
      test("a repeated acquire by the new owner waits for the fence the first one started, and owner_changed follows the fence", async () => {
        let release!: () => void;
        const gate = new Promise<void>((res) => (release = res));
        let gated = false;
        const r = await rig({ beforeFence: async (_ref, f) => { if (gated && f.generation === 2) await gate; } });
        const viewer = await r.attach("viewer");
        if (!viewer.ok) throw new Error("attach");
        await r.join("agent", "agent");
        await r.attach("person");
        gated = true;
        const ask = () => r.host.acquireInput({ tenantId: T, sessionId: S, clientId: "person", kind: "human" });
        let first = false, second = false;
        const a = ask().then((x) => { first = true; return x; });
        await new Promise((res) => setTimeout(res, 10));
        const b = ask().then((x) => { second = true; return x; });
        await new Promise((res) => setTimeout(res, 20));
        expect({ first, second }).toEqual({ first: false, second: false });
        // Round-12 review H1: a look at the session while the fence runs does not return the new owner either; it comes back after the fence.
        let looked = false;
        const early = r.attach("viewer", r.host, { logId: viewer.logId, lastSeq: 0 }).then((x) => { looked = true; return x; });
        await new Promise((res) => setTimeout(res, 20));
        expect(looked).toBe(false);
        release();
        const seenEarly = await early;
        expect(seenEarly.ok && seenEarly.state.generation === 2 ? seenEarly.state.owner?.clientId : null).toBe("person");
        expect(await a).toMatchObject({ ok: true, generation: 2 });
        expect(await b).toMatchObject({ ok: true, generation: 2 });
        const late = await r.attach("viewer", r.host, { logId: viewer.logId, lastSeq: 0 });
        expect(late.ok && late.replay.kind === "events" ? late.replay.events.filter((e) => e.type === "owner_changed" && e.generation === 2) : null).toHaveLength(1);
      });

      test("a fence that failed is not remembered as done: the next acquire by the same owner fences again and the held events are published then", async () => {
        let fail = true;
        const r = await rig({ beforeFence: (_ref, f) => { if (fail && f.generation === 2) throw new Error("display busy"); } });
        const viewer = await r.attach("viewer");
        if (!viewer.ok) throw new Error("attach");
        await r.join("agent", "agent");
        await r.attach("person");
        const ask = () => r.host.acquireInput({ tenantId: T, sessionId: S, clientId: "person", kind: "human" });
        // Round-13 review H2: a failed fence is `busy` for every caller, never a rejected promise.
        expect(await ask()).toMatchObject({ ok: false, reason: "busy" });
        // The same owner asks again: the record changes (a fresh lease) and the fence is attempted again; it answers `busy` too, never a rejection.
        expect(await ask()).toMatchObject({ ok: false, reason: "busy" });
        fail = false;
        expect(await ask()).toMatchObject({ ok: true, generation: 2 });
        expect(r.env.fences.filter((x) => x.fence.generation === 2)).toHaveLength(1);
        const seen = await r.attach("viewer", r.host, { logId: viewer.logId, lastSeq: 0 });
        expect(seen.ok && seen.replay.kind === "events" ? seen.replay.events.filter((e) => e.type === "owner_changed" && e.generation === 2) : null).toHaveLength(1);
      });

      // Round-14 review H1. Problem: the suspend committed `suspending` and a new generation, then its fence failed and the call answered `busy`; the record
      // stayed in `suspending`, which `suspend` and `resume` both refuse, so an ordinary retry could never move it.
      test("a suspend whose fence failed puts the session back to running, and the same call succeeds once the fence works", async () => {
        let fail = true;
        const r = await rig({ beforeFence: () => { if (fail) throw new Error("display busy"); } });
        await r.attach("viewer");
        const first = await r.host.suspend(T, S);
        expect(first).toMatchObject({ ok: false, reason: "busy" });
        const rec = await r.store.get(T, S);
        expect(rec?.state).toBe("running");
        fail = false;
        expect(await r.host.suspend(T, S)).toMatchObject({ ok: true });
        expect((await r.store.get(T, S))?.state).toBe("suspended");
      });

      // Round-15 review H1. Problem: `busy` is also the answer of a call that lost every compare-and-swap without writing anything; the undo then found a
      // `suspending` that ANOTHER host had written, and put it back to `running` while that host was still saving the environment.
      test("a suspend that lost every write does not undo the suspend another host started", async () => {
        const r = await rig();
        await r.attach("viewer");
        let calls = 0;
        const lossy = Object.create(r.store) as typeof r.store;
        // The record this host reads stays the one it first saw (`running`) while every one of its own writes loses: the other host's write is not visible to it.
        let stale: Awaited<ReturnType<typeof r.store.get>> | undefined;
        lossy.get = async (t, s) => {
          const cur = await r.store.get(t, s);
          if (calls < 6) { stale ??= cur; return stale ?? null; }
          return cur;
        };
        lossy.update = async (t, s, v, next) => {
          calls++;
          if (calls > 6) return r.store.update(t, s, v, next);
          if (calls === 1) {
            // The other host's write lands between this call's read and its write.
            const cur = await r.store.get(t, s);
            if (!cur) throw new Error("record vanished");
            const { version: _v, ...rest } = cur;
            await r.store.update(t, s, cur.version, { ...rest, state: "suspending" });
          }
          return null;
        };
        const a = new ComputerHost({ store: lossy, adapter: r.env, now: () => r.clock.t, leaseMs: LEASE, digestKey: "test-digest-key" });
        expect(await a.suspend(T, S)).toMatchObject({ ok: false, reason: "busy" });
        expect((await r.store.get(T, S))?.state).toBe("suspending");
      });

      // Round-15 review H1, the other half. Problem: this call DID write `suspending`, its fence failed, and before the undo another host wrote the same
      // record again (its own suspend moved on); undoing by state alone would turn that host's `suspending` into `running` under its feet.
      test("a suspend whose record another host moved after the write is not undone", async () => {
        let moved = false;
        let touch: () => Promise<void> = async () => {};
        const r = await rig({ beforeFence: async () => { if (!moved) { moved = true; await touch(); } throw new Error("display busy"); } });
        await r.attach("viewer");
        touch = async () => {
          const cur = await r.store.get(T, S);
          if (!cur) throw new Error("record vanished");
          const { version: _v, ...rest } = cur;
          await r.store.update(T, S, cur.version, { ...rest, note: "other host" });
        };
        const a = new ComputerHost({ store: r.store, adapter: r.env, now: () => r.clock.t, leaseMs: LEASE, digestKey: "test-digest-key" });
        const out = await a.suspend(T, S);
        expect(out).toMatchObject({ ok: false, reason: "busy" });
        const now = await r.store.get(T, S);
        expect(now?.state).toBe("suspending");
        expect(now?.note).toBe("other host");
      });

      test("a suspend whose own record could not be put back says so and leaves it for recovery", async () => {
        let calls = 0;
        const r = await rig({ beforeFence: () => { throw new Error("display busy"); } });
        await r.attach("viewer");
        const lossy = Object.create(r.store) as typeof r.store;
        lossy.update = async (t, s, v, next) => (++calls === 1 ? r.store.update(t, s, v, next) : null);
        const a = new ComputerHost({ store: lossy, adapter: r.env, now: () => r.clock.t, leaseMs: LEASE, digestKey: "test-digest-key" });
        const out = await a.suspend(T, S);
        expect(out).toMatchObject({ ok: false, reason: "busy" });
        expect(out.ok ? "" : out.detail).toMatch(/suspending/);
        expect((await r.store.get(T, S))?.state).toBe("suspending");
      });

      // Round-10 review B2. Problem: a call that threw (or ran past the environment's bound) was recorded `unknown` at once while its child could still type;
      // the sender resolved `effect_absent`, sent a new sequence, and the old child landed over it.
      test("an apply that threw is closed in the environment BEFORE it is called unknown; when it cannot be closed the entry stays accepted and the caller is told pending", async () => {
        const r = await rig({ beforeApply: () => { throw new Error("executor died"); } });
        const states: (string | undefined)[] = [];
        const closes: { generation: number; seq: number }[] = [];
        let refuse = false;
        (r.env as unknown as { closeCommands: (ref: unknown, upTo: { generation: number; seq: number }) => Promise<void> }).closeCommands = async (_ref, upTo) => {
          states.push((await r.store.listLedger(T, S, "accepted")).length ? "accepted" : "settled");
          closes.push(upTo);
          if (refuse) throw new Error("the child could not be ended");
        };
        const g = await r.join("agent", "agent");
        expect(await r.send("agent", g, 1, text("a"))).toEqual({ status: "unknown", generation: g, seq: 1 });
        expect(states).toEqual(["accepted"]); // closed while the entry was still accepted
        expect(closes).toEqual([{ generation: g, seq: 1 }]);
        refuse = true;
        expect(await r.send("agent", g, 2, text("b"))).toEqual({ status: "pending", generation: g, seq: 2 });
        expect((await r.store.getLedger(T, S, ledgerKey("agent", g, 2)))?.state).toBe("accepted");
        expect((await r.store.listLedger(T, S, "accepted")).map((x) => x.seq)).toEqual([2]);
        expect(await r.host.resolveCommand({ tenantId: T, sessionId: S, clientId: "agent", generation: g, seq: 2, outcome: "effect_absent" })).toMatchObject({ ok: false, reason: "busy" });
        refuse = false;
        const rec = await r.restart().recover();
        expect(rec.unknown.map((x) => x.key)).toHaveLength(1);
      });

      // Round-10 review B3. Problem: recovery listed the sessions, then closed with the epoch of that listing; a session resumed in between has a newer
      // epoch, so the mark was for an epoch that no longer ran and the old executor of the new one was not refused.
      test("recovery fences the session's CURRENT epoch and generation, read after the ledger, not the ones of the listing", async () => {
        const r = await rig({ beforeApply: () => new Promise<void>(() => {}) });
        (r.env as unknown as { closeCommands: () => Promise<void> }).closeCommands = async () => {};
        const g = await r.join("agent", "agent");
        void r.send("agent", g, 1, text("x"));
        await new Promise((res) => setTimeout(res, 5));
        const real = await r.store.get(T, S);
        const list = r.store.list.bind(r.store);
        (r.store as { list: typeof list }).list = async () => (await list()).map((x) => ({ ...x, epoch: x.epoch - 1 })); // a listing taken before the session was resumed
        const before = r.env.fences.length; // the join's own fence is the same pair: only a fence made BY recovery counts
        await r.restart().recover();
        expect(r.env.fences.slice(before).at(-1)?.fence).toEqual({ epoch: real!.epoch, generation: g });
      });

      // Round-10 review B4. Problem: a fractional seq passed the only check (`seq <= lastSeq`) and an environment then wrote a file name it could not read back.
      test("a command whose generation or seq is not a whole number is refused before it touches the ledger", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        for (const seq of [1.5, 0, -1, Number.NaN, 2 ** 60, Number.POSITIVE_INFINITY]) {
          expect(await r.send("agent", g, seq, text("x"))).toMatchObject({ status: "rejected", reason: "invalid_command" });
        }
        expect(await r.send("agent", -1, 1, text("x"))).toMatchObject({ status: "rejected", reason: "invalid_command" });
        expect(await r.send("agent", 1.5, 1, text("x"))).toMatchObject({ status: "rejected", reason: "invalid_command" });
        expect(await r.store.listLedger(T, S)).toEqual([]);
        expect(r.env.applied).toEqual([]);
        expect((await r.send("agent", g, 1, text("ok"))).status).toBe("applied"); // the sequence was not moved by the refused ones
      });

      // Round-10 review H1. Problem: the ledger claim is written BEFORE the owner is checked, so recovery closed «up to seq 10000» for a stranger's claim
      // and the real owner's next ten thousand commands were refused as closed.
      test("recovery closes only what the current owner could have run: a stranger's claim is recorded as not run, a future generation is left accepted", async () => {
        const r = await rig({ beforeApply: () => new Promise<void>(() => {}) });
        const closes: { generation: number; seq: number }[] = [];
        (r.env as unknown as { closeCommands: (ref: unknown, upTo: { generation: number; seq: number }) => Promise<void> }).closeCommands = async (_ref, upTo) => { closes.push(upTo); };
        const g = await r.join("agent", "agent");
        void r.send("agent", g, 1, text("x"));
        await new Promise((res) => setTimeout(res, 5));
        const claim = (clientId: string, generation: number, seq: number) => r.store.claimLedger(T, S, { key: ledgerKey(clientId, generation, seq), clientId, generation, seq, summary: "text", digest: "d", state: "accepted", reason: null, eventSeq: null, at: 1 });
        await claim("stranger", g, 10_000);
        await claim("agent", g + 3, 5);
        const rec = await r.restart().recover();
        expect(closes).toEqual([{ generation: g, seq: 1 }]);
        expect(rec.unknown.map((x) => x.key)).toHaveLength(1);
        expect(rec.unclosed.map((x) => x.key)).toEqual([ledgerKey("agent", g + 3, 5)]);
        expect((await r.store.listLedger(T, S, "absent")).map((x) => x.seq)).toEqual([10_000]);
      });

      // Round-10 review H2. Problem: the event was published before the conditional settle, so the loser of a race had already told every viewer an
      // outcome that the record then refused.
      test("a call that lost the race to recovery publishes no outcome of its own", async () => {
        let release!: () => void;
        const gate = new Promise<void>((res) => (release = res));
        const r = await rig({ beforeApply: () => gate });
        const viewer = await r.attach("viewer");
        if (!viewer.ok) throw new Error("attach");
        const g = await r.join("agent", "agent");
        const old = r.send("agent", g, 1, text("x"));
        await new Promise((res) => setTimeout(res, 5));
        await r.restart().recover();
        release();
        expect(await old).toEqual({ status: "unknown", generation: g, seq: 1 });
        const seen = await r.attach("viewer", r.host, { logId: viewer.logId, lastSeq: 0 });
        const outcomes = seen.ok && seen.replay.kind === "events" ? seen.replay.events.filter((e) => e.type === "command").map((e) => (e.type === "command" ? e.outcome : null)) : null;
        expect(outcomes).toEqual([]); // the new host's recovery wrote to ITS log; this host published nothing for the lost call
      });

      // Round-11 review B1. Problem: the reference only declared that its effects end with its executor; a restart in one process left the old call
      // alive, it ran after recovery had called it `unknown`, and the sender who resolved `effect_absent` and sent again got the effect twice. Judged by
      // the DOCUMENT, never by the answers.
      test("a live old executor does not run its command after recovery called it unknown: the document holds the new command once", async () => {
        let release!: () => void;
        const gate = new Promise<void>((res) => (release = res));
        let held = false;
        const r = await rig({ beforeApply: async () => { if (!held) { held = true; await gate; } } });
        const g = await r.join("agent", "agent");
        const old = r.send("agent", g, 1, text("x"));
        await new Promise((res) => setTimeout(res, 5));
        const next = r.restart();
        expect((await next.recover()).unknown).toHaveLength(1);
        await r.attach("agent", next);
        expect(await next.resolveCommand({ tenantId: T, sessionId: S, clientId: "agent", generation: g, seq: 1, outcome: "effect_absent" })).toEqual({ ok: true });
        expect((await r.send("agent", g, 2, text("x"), next)).status).toBe("applied");
        release();
        expect((await old).status).toBe("unknown");
        await new Promise((res) => setTimeout(res, 5));
        expect(r.env.document(R)).toBe("x");
        expect(r.env.applied.map((a) => a.seq)).toEqual([2]);
      });

      // Round-11 review B2. Problem: a call that found an OLDER pair already confirmed emptied the queue of held events, so `owner_changed(G+1)` was
      // published while the fence of G+1 was still running.
      test("owner_changed of a newer generation waits for ITS fence, even when an older pair is confirmed meanwhile", async () => {
        let hold = false;
        let release!: () => void;
        const gate = new Promise<void>((res) => (release = res));
        const r = await rig({ beforeFence: async () => { if (hold) await gate; } });
        const viewer = await r.attach("viewer");
        if (!viewer.ok) throw new Error("attach");
        const g = await r.join("agent", "agent");
        const rec = await r.store.get(T, S);
        hold = true;
        const handover = r.join("person", "human");
        await new Promise((res) => setTimeout(res, 5));
        // A second call for the PREVIOUS pair, confirmed already, runs while the new fence is still waiting.
        await (r.host as unknown as { confirmFence(t: string, s: string, e: number, g: number): Promise<void> }).confirmFence(T, S, rec!.epoch, g);
        // The log itself (a client's look would wait for the fence, round-12 review H1): nothing of the new generation is in it yet.
        const logged = () => {
          const rep = (r.host as unknown as { rt(t: string, s: string): { log: { since(c: { logId: string; lastSeq: number } | null): { kind: string; events?: { type: string; generation?: number }[] } } } }).rt(T, S).log.since({ logId: viewer.logId, lastSeq: 0 });
          return rep.kind === "events" ? (rep.events ?? []).filter((e) => e.type === "owner_changed").map((e) => e.generation) : null;
        };
        expect(logged()).not.toContain(g + 1);
        // Round-12 review H1: the look waits for the fence, so it can never return the new generation early.
        let looked = false;
        const seenP = r.attach("viewer", r.host, { logId: viewer.logId, lastSeq: 0 }).then((x) => { looked = true; return x; });
        await new Promise((res) => setTimeout(res, 20));
        expect(looked).toBe(false);
        release();
        expect(await handover).toBe(g + 1);
        const seen = await seenP;
        expect(seen.ok ? seen.state.generation : null).toBe(g + 1);
        const after = await r.attach("viewer", r.host, { logId: viewer.logId, lastSeq: 0 });
        const later = after.ok && after.replay.kind === "events" ? after.replay.events.filter((e) => e.type === "owner_changed").map((e) => (e.type === "owner_changed" ? e.generation : null)) : null;
        expect(later).toContain(g + 1);
      });

      // Round-11 review H1. Problem: the test for a generation the record has not reached applied to a RUNNING session only; a suspended one closed it.
      test("a claim of a future generation stays accepted and reported also when the session is not running", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        const closes: { generation: number; seq: number }[] = [];
        (r.env as unknown as { closeCommands: (ref: unknown, upTo: { generation: number; seq: number }) => Promise<void> }).closeCommands = async (_ref, upTo) => { closes.push(upTo); };
        await r.store.claimLedger(T, S, { key: ledgerKey("agent", g + 3, 5), clientId: "agent", generation: g + 3, seq: 5, summary: "text", digest: "d", state: "accepted", reason: null, eventSeq: null, at: 1 });
        const rec0 = await r.store.get(T, S);
        await r.store.update(T, S, rec0!.version, { ...rec0!, state: "suspended", snapshotRef: "snap-x" } as never);
        const rec = await r.restart().recover();
        expect(closes).toEqual([]);
        expect(rec.unknown).toEqual([]);
        expect(rec.unclosed.map((x) => x.key)).toEqual([ledgerKey("agent", g + 3, 5)]);
        expect((await r.store.getLedger(T, S, ledgerKey("agent", g + 3, 5)))?.state).toBe("accepted");
      });

      // Round-11 review H2. Problem: two transitions of one command that both win published in the order their stores returned, not the order they
      // were made; the log said «resolved» before «unknown».
      test("the events of two successful transitions of one command come in the order the transitions were made", async () => {
        const r = await rig({ beforeApply: () => { throw new Error("link lost"); } });
        const viewer = await r.attach("viewer");
        if (!viewer.ok) throw new Error("attach");
        const g = await r.join("agent", "agent");
        const real = r.store.settleLedger!.bind(r.store);
        let slow = true;
        (r.store as { settleLedger: typeof real }).settleLedger = async (t, s, e, from) => {
          const ok = await real(t, s, e, from);
          if (slow && e.state === "unknown" && e.eventSeq === null) { slow = false; await new Promise((res) => setTimeout(res, 40)); } // the write is visible, its caller resumes late
          return ok;
        };
        const sent = r.send("agent", g, 1, text("a"));
        await new Promise((res) => setTimeout(res, 15));
        const resolved = await r.host.resolveCommand({ tenantId: T, sessionId: S, clientId: "agent", generation: g, seq: 1, outcome: "effect_absent" });
        await sent;
        expect(resolved).toEqual({ ok: true });
        const seen = await r.attach("viewer", r.host, { logId: viewer.logId, lastSeq: 0 });
        const order = seen.ok && seen.replay.kind === "events" ? seen.replay.events.filter((e) => e.type === "command" || e.type === "command_resolved").map((e) => e.type === "command" ? `command:${e.outcome}` : "resolved") : null;
        expect(order).toEqual(["command:unknown", "resolved"]);
      });

      // Round-12 review H1. Problem: `renewInput` of a new owner (like `attach`) returned while the fence of its generation still ran.
      test("the new owner's heartbeat does not return before the fence of its generation has completed", async () => {
        let release!: () => void;
        const gate = new Promise<void>((res) => (release = res));
        let gated = false;
        const r = await rig({ beforeFence: async (_ref, f) => { if (gated && f.generation === 2) await gate; } });
        await r.join("agent", "agent");
        await r.attach("person");
        gated = true;
        const grant = r.host.acquireInput({ tenantId: T, sessionId: S, clientId: "person", kind: "human" });
        await new Promise((res) => setTimeout(res, 10));
        let renewed = false;
        const beat = r.host.renewInput({ tenantId: T, sessionId: S, clientId: "person", generation: 2 }).then((x) => { renewed = true; return x; });
        await new Promise((res) => setTimeout(res, 20));
        expect(renewed).toBe(false);
        release();
        expect(await grant).toMatchObject({ ok: true, generation: 2 });
        expect(await beat).toEqual({ ok: true });
      });

      // Round-12 review H2. Problem: the first of two ownership transitions committed, but its caller resumed after the second had published, and the
      // log ended with the first owner while the store held the second.
      test("the log ends with the stored owner when the caller of an earlier transfer resumes after a later one has published", async () => {
        const r = await rig();
        const viewer = await r.attach("viewer");
        if (!viewer.ok) throw new Error("attach");
        const g = await r.join("agent", "agent");
        await r.attach("person");
        await r.attach("other");
        const real = r.store.update.bind(r.store);
        let late = true;
        let release!: () => void;
        const gate = new Promise<void>((res) => (release = res));
        (r.store as { update: typeof real }).update = async (t, s, v, next) => {
          const out = await real(t, s, v, next);
          if (late && out && next.input.owner?.clientId === "person") { late = false; await gate; } // committed and visible, the caller resumes late
          return out;
        };
        const first = r.host.transferInput({ tenantId: T, sessionId: S, clientId: "agent", generation: g, to: { kind: "human", clientId: "person" } });
        await new Promise((res) => setTimeout(res, 15));
        const second = await r.host.transferInput({ tenantId: T, sessionId: S, clientId: "person", generation: g + 1, to: { kind: "human", clientId: "other" } });
        expect(second).toMatchObject({ ok: true, generation: g + 2 });
        release();
        await first;
        const seen = await r.attach("viewer", r.host, { logId: viewer.logId, lastSeq: 0 });
        const owners = seen.ok && seen.replay.kind === "events" ? seen.replay.events.filter((e) => e.type === "owner_changed").map((e) => (e.type === "owner_changed" ? `${e.generation}:${e.owner?.clientId ?? "-"}` : "")) : null;
        expect(owners?.at(-1)).toBe(`${g + 2}:other`);
        expect(owners).not.toContain(`${g + 1}:person`);
      });

      // Round-13 review B2. Problem: two `resume` calls both read `suspended`; the second reached `restore` after the first had finished and the new owner's
      // handover had been confirmed, and the restore put the old snapshot's fence back under a live owner, so an old command passed.
      test("two resumes of one session run one after the other: the second finds it running and restores nothing", async () => {
        let restores = 0;
        let release!: () => void;
        const gate = new Promise<void>((res) => (release = res));
        const r = await rig({ beforeRestore: async () => { restores++; if (restores === 1) await gate; } });
        await r.join("agent", "agent");
        expect(await r.host.suspend(T, S)).toEqual({ ok: true });
        const first = r.host.resume(T, S);
        const second = r.host.resume(T, S);
        await new Promise((res) => setTimeout(res, 20));
        expect(restores).toBe(1); // the second does not start its restore while the first one is running
        release();
        expect(await first).toMatchObject({ ok: true });
        expect(await second).toMatchObject({ ok: false, reason: "session_not_running" });
        expect(restores).toBe(1);
      });

      test("a restore never lowers the fence of the memory it replaces", async () => {
        const env = new ReferenceEnvironment();
        const ref = { tenantId: T, sessionId: S };
        await env.start({ ...ref, profileId: "p", epoch: 1 });
        await env.fence(ref, { epoch: 1, generation: 2 });
        const snap = await env.suspend(ref);
        await env.fence(ref, { epoch: 1, generation: 9 }); // a handover confirmed after the snapshot was taken
        const res = await env.restore({ ...ref, snapshotRef: snap!.snapshotRef, epoch: 2 });
        expect(res.ok).toBe(true);
        expect(await env.apply(ref, { action: text("old"), fence: { epoch: 1, generation: 5 }, seq: 1 })).toMatchObject({ ok: false, reason: "stale_fence" });
      });

      // Round-13 review H1. Problem: `attach` read the log's head after an await, so a handover that finished meanwhile was inside `headSeq` while the record
      // shown still named the old owner; a client that went on from `headSeq` never saw the change.
      test("an attach that is delayed while frames are switched on never shows an owner older than its head", async () => {
        let release!: () => void;
        const gate = new Promise<void>((res) => (release = res));
        let gated = false;
        const r = await rig();
        const real = r.env.setFrameDemand.bind(r.env);
        r.env.setFrameDemand = async (ref, wanted) => { if (gated) await gate; return real(ref, wanted); };
        const g = await r.join("agent", "agent");
        await r.attach("person");
        gated = true;
        const slow = r.host.attach({ tenantId: T, sessionId: S, clientId: "viewer", versions: V1, wantFrames: true });
        await new Promise((res) => setTimeout(res, 15));
        const t = await r.host.transferInput({ tenantId: T, sessionId: S, clientId: "agent", generation: g, to: { kind: "human", clientId: "person" } });
        expect(t).toMatchObject({ ok: true, generation: g + 1 });
        gated = false;
        release();
        const out = await slow;
        if (!out.ok) throw new Error(out.reason);
        const probe = await r.host.attach({ tenantId: T, sessionId: S, clientId: "probe", versions: V1, cursor: { logId: out.logId, lastSeq: 0 } });
        const change = probe.ok && probe.replay.kind === "events" ? probe.replay.events.find((e) => e.type === "owner_changed" && e.generation === g + 1) : undefined;
        expect(change).toBeDefined();
        // The pair is consistent: an owner older than the change comes with a head that is still before the change.
        if (out.state.generation <= g) expect(out.state.headSeq).toBeLessThan(change!.seq);
      });

      // Round-13 review H2. Problem: a fence that failed in the branch that changed the generation reached the caller as a rejected promise, while the same
      // failure a step later answered `busy`.
      test("a fence that fails while an expired owner is replaced answers busy for the caller of attach, as everywhere else", async () => {
        let fail = false;
        const r = await rig({ beforeFence: async () => { if (fail) throw new Error("display release not confirmed"); } });
        await r.join("agent", "agent");
        r.clock.t += LEASE + 1_000; // the owner's lease ran out
        fail = true;
        const out = await r.host.attach({ tenantId: T, sessionId: S, clientId: "late", versions: V1 });
        expect(out).toMatchObject({ ok: false, reason: "busy" });
        fail = false;
        expect((await r.host.attach({ tenantId: T, sessionId: S, clientId: "late", versions: V1 })).ok).toBe(true); // the failure is not remembered
      });

      test("the winner of a settlement leaves its event number in the record", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        const res = await r.send("agent", g, 1, text("a"));
        if (res.status !== "applied") throw new Error("not applied");
        expect(res.receipt.eventSeq).toBeGreaterThan(0);
        const e = (await r.store.listLedger(T, S, "applied"))[0]!;
        expect(e.eventSeq).toBe(res.receipt.eventSeq);
      });

      // Round-10 review H4. Problem: an environment written before `closeCommands` existed kept the old defect for ever, silently.
      test("an environment with no way to close and no statement that its effects end with its executor leaves its accepted commands accepted and reported", async () => {
        const r = await rig({ beforeApply: () => new Promise<void>(() => {}) });
        (r.env as unknown as { effectsEndWithExecutor: boolean; closeCommands: undefined }).effectsEndWithExecutor = false;
        (r.env as unknown as { closeCommands: undefined }).closeCommands = undefined;
        const g = await r.join("agent", "agent");
        void r.send("agent", g, 1, text("x"));
        await new Promise((res) => setTimeout(res, 5));
        const rec = await r.restart().recover();
        expect(rec.unknown).toEqual([]);
        expect(rec.unclosed).toHaveLength(1);
        expect(await r.store.listLedger(T, S, "accepted")).toHaveLength(1);
      });

      // The same declaration on the path of a call that threw: without it the entry must not become `unknown` either (round-10 review H4).
      test("an apply that threw on an environment that cannot close and does not declare its effects ended stays accepted, not unknown", async () => {
        const r = await rig({ beforeApply: () => { throw new Error("x"); } });
        (r.env as unknown as { effectsEndWithExecutor: boolean; closeCommands: undefined }).effectsEndWithExecutor = false;
        (r.env as unknown as { closeCommands: undefined }).closeCommands = undefined;
        const g = await r.join("agent", "agent");
        expect((await r.send("agent", g, 1, text("a"))).status).toBe("pending");
        expect(await r.store.listLedger(T, S, "accepted")).toHaveLength(1);
        expect(await r.store.listLedger(T, S, "unknown")).toHaveLength(0);
      });

      // Round-16 review B3. Problem: `effectsEndWithExecutor` says what happens when the executor DIES; an `apply` that merely threw (a timeout) leaves
      // the executor alive and its call running, yet the host took the declaration as proof and published `unknown`; the sender resolved `effect_absent`,
      // sent a new sequence and the old call landed after it. Premise: death of the executor is proved only by `recover()`, never by an exception.
      test("an apply that threw on an environment whose effects end only with its executor stays accepted (pending); recover(), after the executor is gone, calls it unknown", async () => {
        const r = await rig({ beforeApply: () => { throw new Error("timed out"); } });
        (r.env as unknown as { effectsEndWithExecutor: boolean }).effectsEndWithExecutor = true;
        (r.env as unknown as { closeCommands: undefined }).closeCommands = undefined;
        const g = await r.join("agent", "agent");
        expect(await r.send("agent", g, 1, text("a"))).toEqual({ status: "pending", generation: g, seq: 1 });
        expect(await r.store.listLedger(T, S, "unknown")).toHaveLength(0);
        const rec = await r.restart().recover();
        expect(rec.unknown).toHaveLength(1);
        expect(rec.unclosed).toEqual([]);
      });

      test("a store without the conditional settlement is refused when the host is built", async () => {
        const env = new ReferenceEnvironment();
        const store = makeStore();
        expect(() => new ComputerHost({ store: { ...store, settleLedger: undefined } as never, adapter: env })).toThrow(/settleLedger/);
      });

      test("two resolutions of one unknown command that race: one wins, the other is told busy, and the record is the winner's", async () => {
        const r = await rig({ beforeApply: () => { throw new Error("x"); } });
        const g = await r.join("agent", "agent");
        await r.send("agent", g, 1, text("a"));
        const ref = { tenantId: T, sessionId: S, clientId: "agent", generation: g, seq: 1 };
        const [x, y] = await Promise.all([r.host.resolveCommand({ ...ref, outcome: "effect_absent" }), r.host.resolveCommand({ ...ref, outcome: "effect_observed" })]);
        expect([x.ok, y.ok].filter(Boolean)).toHaveLength(1);
        expect([x, y].find((z) => !z.ok)).toMatchObject({ reason: "busy" });
        const state = x.ok ? "absent" : "applied";
        expect(await r.store.listLedger(T, S, state)).toHaveLength(1);
      });

      test("the sender resolves an unknown command by what it saw; the key stays spent", async () => {
        const r = await rig({ beforeApply: () => { throw new Error("x"); } });
        const g = await r.join("agent", "agent");
        await r.send("agent", g, 1, text("a"));
        expect(await r.host.resolveCommand({ tenantId: T, sessionId: S, clientId: "agent", generation: g, seq: 1, outcome: "effect_absent" })).toEqual({ ok: true });
        expect(await r.send("agent", g, 1, text("a"))).toMatchObject({ status: "rejected", detail: "recorded as not applied" });
        expect(await r.host.resolveCommand({ tenantId: T, sessionId: S, clientId: "agent", generation: g, seq: 1, outcome: "effect_absent" })).toMatchObject({ ok: false, reason: "busy" });
      });
    });

    describe("isolation and rights", () => {
      test("another tenant sees an unknown session, not a refusal that proves it exists", async () => {
        const r = await rig();
        const a = await r.host.attach({ tenantId: "tenant-b", sessionId: S, clientId: "x", versions: V1 });
        expect(a).toEqual({ ok: false, reason: "unknown_session" });
      });

      test("one profile has one writer: a second session on it is refused until the first stops", async () => {
        const r = await rig();
        expect(await r.host.create({ tenantId: T, sessionId: "s2", profileId: "profile-1" })).toEqual({ ok: false, reason: "profile_in_use" });
        await r.host.stop(T, S);
        expect((await r.host.create({ tenantId: T, sessionId: "s2", profileId: "profile-1" })).ok).toBe(true);
      });

      test("a client that has never attached to this host is told to attach, whatever it guesses", async () => {
        const r = await rig();
        expect(await r.send("ghost", 1, 1, text("a"))).toEqual({ status: "rejected", reason: "not_attached" });
        expect(await r.host.acquireInput({ tenantId: T, sessionId: S, clientId: "ghost", kind: "agent" })).toEqual({ ok: false, reason: "not_attached" });
      });

      test("a revoked client loses the session at once and cannot acquire or receive it again", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        await r.host.revokeClient(T, S, "agent");
        expect(await r.send("agent", g, 1, text("a"))).toEqual({ status: "rejected", reason: "stale_generation" });
        expect(await r.host.acquireInput({ tenantId: T, sessionId: S, clientId: "agent", kind: "agent" })).toEqual({ ok: false, reason: "revoked" });
        const gp = await r.join("person", "human");
        expect(await r.host.transferInput({ tenantId: T, sessionId: S, clientId: "person", generation: gp, to: { kind: "agent", clientId: "agent" } })).toEqual({ ok: false, reason: "revoked" });
      });

      test("typed text and key codes never appear in events or the ledger", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        await r.send("agent", g, 1, text("hunter2-secret"));
        await r.send("agent", g, 2, { type: "key", kind: "down", code: "KeyP" });
        await r.send("agent", g, 3, { type: "clipboard-set", text: "token-abc" });
        const a = await r.attach("agent", r.host, { logId: "x", lastSeq: 0 });
        const events = a.ok ? JSON.stringify(a.replay) : "";
        const ledger = JSON.stringify(await r.store.listLedger(T, S));
        for (const s of ["hunter2", "KeyP", "token-abc"]) {
          expect(events).not.toContain(s);
          expect(ledger).not.toContain(s);
        }
      });

      test("an environment without a capability refuses the command explicitly", async () => {
        const r = await rig({ capabilities: ["keyboard", "frames"] });
        const g = await r.join("agent", "agent");
        expect((await r.send("agent", g, 1, text("a"))).status).toBe("applied");
        expect(await r.send("agent", g, 2, { type: "pointer", kind: "move", x: 1, y: 2 })).toEqual({ status: "rejected", reason: "unsupported" });
      });
    });

    describe("version negotiation", () => {
      test("the highest common version is chosen, and no overlap is refused", async () => {
        const r = await rig();
        const ok = await r.host.attach({ tenantId: T, sessionId: S, clientId: "a", versions: { min: { major: 1, minor: 0 }, max: { major: 1, minor: 4 } } });
        expect(ok).toMatchObject({ ok: true, version: { major: 1, minor: 0 } });
        const no = await r.host.attach({ tenantId: T, sessionId: S, clientId: "b", versions: { min: { major: 2, minor: 0 }, max: { major: 2, minor: 3 } } });
        expect(no).toEqual({ ok: false, reason: "version_unsupported" });
      });
    });

    describe("reconnect", () => {
      test("after a host restart the client is not attached until it attaches, and then continues with the persisted generation", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        await r.send("agent", g, 1, text("a"));
        const next = r.restart();
        expect(await r.send("agent", g, 2, text("b"), next)).toEqual({ status: "rejected", reason: "not_attached" });
        const a = await r.attach("agent", next);
        expect(a).toMatchObject({ ok: true, state: { generation: g, owner: { clientId: "agent" } } });
        expect((await r.send("agent", g, 2, text("b"), next)).status).toBe("applied");
        expect(r.env.document(R)).toBe("ab");
      });

      test("a client that missed events gets each exactly once, in order", async () => {
        const r = await rig();
        const first = await r.attach("viewer");
        if (!first.ok) throw new Error("attach");
        const cursor = { logId: first.logId, lastSeq: first.state.headSeq };
        const g = await r.join("agent", "agent");
        await r.send("agent", g, 1, text("a"));
        await r.send("agent", g, 2, text("b"));
        const back = await r.attach("viewer", r.host, cursor);
        if (!back.ok || back.replay.kind !== "events") throw new Error("expected events");
        const seqs = back.replay.events.map((e) => e.seq);
        expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
        expect(new Set(seqs).size).toBe(seqs.length);
        expect(back.replay.events.filter((e) => e.type === "command")).toHaveLength(2);
        const again = await r.attach("viewer", r.host, { logId: back.logId, lastSeq: back.state.headSeq });
        expect(again.ok && again.replay).toEqual({ kind: "events", events: [] });
      });

      test("a dropped range, a cursor from another incarnation and one ahead of the head are reported as gaps, with the current state still returned", async () => {
        const r = await rig({ maxEvents: 3 });
        const first = await r.attach("viewer");
        if (!first.ok) throw new Error("attach");
        const g = await r.join("agent", "agent");
        for (let i = 1; i <= 6; i++) await r.send("agent", g, i, text("x"));
        const dropped = await r.attach("viewer", r.host, { logId: first.logId, lastSeq: 1 });
        expect(dropped).toMatchObject({ ok: true, replay: { kind: "gap", reason: "dropped" }, state: { generation: g } });
        const other = await r.attach("viewer", r.restart(), { logId: first.logId, lastSeq: 1 });
        expect(other).toMatchObject({ ok: true, replay: { kind: "gap", reason: "other_incarnation" } });
        const ahead = await r.attach("viewer", r.host, { logId: first.logId, lastSeq: 9999 });
        expect(ahead).toMatchObject({ ok: true, replay: { kind: "gap", reason: "ahead_of_head" } });
      });

      test("attaching changes nobody's ownership", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        await r.attach("viewer");
        const a = await r.attach("agent");
        expect(a).toMatchObject({ ok: true, state: { generation: g, owner: { kind: "agent", clientId: "agent" } } });
      });
    });

    describe("viewing is separate from the task", () => {
      test("turning the view off or leaving stops frame production but not the session or its owner", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        await r.attach("viewer");
        expect(await r.host.setViewing(T, S, "viewer", true)).toEqual({ ok: true, frameDemand: true });
        expect(r.env.frameDemand(R)).toBe(true);
        expect(await r.host.setViewing(T, S, "viewer", false)).toEqual({ ok: true, frameDemand: false });
        expect(r.env.frameDemand(R)).toBe(false);
        await r.host.setViewing(T, S, "viewer", true);
        await r.host.detach(T, S, "viewer");
        expect(r.env.frameDemand(R)).toBe(false);
        expect((await r.send("agent", g, 1, text("still working"))).status).toBe("applied");
        expect((await r.attach("agent")).ok && (await r.attach("agent"))).toMatchObject({ state: { state: "running", owner: { clientId: "agent" } } });
      });

      test("frames stay on while any one viewer remains", async () => {
        const r = await rig();
        await r.attach("v1");
        await r.attach("v2");
        await r.host.setViewing(T, S, "v1", true);
        await r.host.setViewing(T, S, "v2", true);
        await r.host.detach(T, S, "v1");
        expect(r.env.frameDemand(R)).toBe(true);
        await r.host.detach(T, S, "v2");
        expect(r.env.frameDemand(R)).toBe(false);
      });
    });

    describe("suspend and restore", () => {
      test("a snapshot restore keeps unsaved work (process) but starts with no owner at a newer generation: the old owner does not come back", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        await r.send("agent", g, 1, text("unsaved"));
        expect(await r.host.suspend(T, S)).toEqual({ ok: true });
        expect(await r.send("agent", g, 2, text("x"))).toMatchObject({ status: "rejected" });
        expect(await r.host.resume(T, S)).toEqual({ ok: true, continuity: "process" });
        expect(r.env.document(R)).toBe("unsaved");
        const a = await r.attach("agent");
        expect(a).toMatchObject({ ok: true, state: { state: "running", owner: null } });
        expect(await r.send("agent", g, 2, text("x"))).toEqual({ status: "rejected", reason: "stale_generation" });
        const g2 = await r.join("agent", "agent");
        expect(g2).toBeGreaterThan(g);
      });

      test("the environment's own fence is raised again after a restore, although the snapshot carried an old one", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        await r.send("agent", g, 1, text("a"));
        await r.host.suspend(T, S);
        await r.host.resume(T, S);
        const floor = r.env.floor(R)!;
        expect(floor.generation).toBeGreaterThan(g);
        expect(floor.epoch).toBe(2);
      });

      test("a right revoked before the snapshot or after it is still revoked after the restore", async () => {
        const r = await rig();
        await r.join("agent", "agent");
        await r.host.suspend(T, S);
        await r.host.revokeClient(T, S, "agent");
        await r.host.resume(T, S);
        await r.attach("agent");
        expect(await r.host.acquireInput({ tenantId: T, sessionId: S, clientId: "agent", kind: "agent" })).toEqual({ ok: false, reason: "revoked" });
      });

      test("an incompatible snapshot is refused; only an explicit allowance reopens the application from its saved profile", async () => {
        const r = await rig({ incompatibleSnapshots: true });
        const g = await r.join("agent", "agent");
        await r.send("agent", g, 1, text("saved"));
        await r.send("agent", g, 2, save);
        await r.send("agent", g, 3, text("-unsaved"));
        await r.host.suspend(T, S);
        expect(await r.host.resume(T, S)).toEqual({ ok: false, reason: "incompatible_snapshot" });
        expect((await r.attach("agent")).ok && (await r.attach("agent"))).toMatchObject({ state: { state: "suspended" } });
        expect(await r.host.resume(T, S, { allowFresh: true })).toEqual({ ok: true, continuity: "reopened" });
        expect(r.env.document(R)).toBe("saved");
      });

      test("an environment that cannot sleep says so and the session keeps running", async () => {
        const r = await rig({ canSuspend: false });
        const g = await r.join("agent", "agent");
        expect(await r.host.suspend(T, S)).toEqual({ ok: false, reason: "unsupported", detail: "suspend" });
        const a = await r.attach("agent");
        expect(a).toMatchObject({ ok: true, state: { state: "running" } });
        const g2 = await r.join("agent", "agent");
        expect(g2).toBeGreaterThan(g);
      });

      test("stop frees the profile and ends every grant", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        await r.host.stop(T, S);
        expect(await r.send("agent", g, 1, text("a"))).toMatchObject({ status: "rejected" });
        expect((await r.host.create({ tenantId: T, sessionId: "next", profileId: "profile-1" })).ok).toBe(true);
      });
    });

    describe("start failure", () => {
      test("a failed start leaves a failed record and releases the profile", async () => {
        const store = makeStore();
        const env = new ReferenceEnvironment();
        env.start = async () => {
          throw new Error("no room");
        };
        const host = new ComputerHost({ store, adapter: env });
        expect(await host.create({ tenantId: T, sessionId: S, profileId: "p" })).toEqual({ ok: false, reason: "action_failed", detail: "start failed" });
        expect((await store.get(T, S))?.state).toBe("failed");
        expect(await store.claimProfile(T, "p", "other")).toBe("claimed");
      });
    });

    describe("review defects of the first milestone", () => {
      const B = "tenant-b";

      test("the same session and profile ids in two tenants are two sessions in the environment: text, saves and fences never cross", async () => {
        const r = await rig();
        const ga = await r.join("agent", "agent");
        expect((await r.host.create({ tenantId: B, sessionId: S, profileId: "profile-1" })).ok).toBe(true);
        await r.host.attach({ tenantId: B, sessionId: S, clientId: "agent", versions: V1 });
        const gb = await r.host.acquireInput({ tenantId: B, sessionId: S, clientId: "agent", kind: "agent" });
        if (!gb.ok) throw new Error("acquire");
        expect((await r.host.submit({ tenantId: B, sessionId: S, clientId: "agent", generation: gb.generation, seq: 1, action: text("in-b") })).status).toBe("applied");
        expect((await r.send("agent", ga, 1, text("in-a"))).status).toBe("applied");
        expect(r.env.document(R)).toBe("in-a");
        expect(r.env.document({ tenantId: B, sessionId: S })).toBe("in-b");
        await r.send("agent", ga, 2, save);
        expect(r.env.profile(T, "profile-1")).toBe("in-a");
        expect(r.env.profile(B, "profile-1")).toBeUndefined();
      });

      test("two concurrent copies of one command: one effect, the other is told the first", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        const [x, y] = await Promise.all([r.send("agent", g, 1, text("once")), r.send("agent", g, 1, text("once"))]);
        expect([x.status, y.status]).toContain("applied");
        expect([x, y].filter((z) => z.status === "applied" && !z.replayed)).toHaveLength(1);
        expect(r.env.applied).toHaveLength(1);
        expect(r.env.document(R)).toBe("once");
      });

      test("the same key with other content of the SAME size is a conflict (identity is the whole action, not its redacted summary)", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        expect((await r.send("agent", g, 1, text("abc"))).status).toBe("applied");
        expect(await r.send("agent", g, 1, text("xyz"))).toEqual({ status: "rejected", reason: "duplicate_conflict" });
        expect(r.env.document(R)).toBe("abc");
        // The ledger holds a digest, never the typed text.
        expect(JSON.stringify(await r.store.listLedger(T, S))).not.toContain("abc");
      });

      test("a host with another digest key (an unconfigured restart) refuses a replay rather than guess: the safe direction", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        await r.send("agent", g, 1, text("once"));
        const other = new ComputerHost({ store: r.store, adapter: r.env, now: () => r.clock.t, leaseMs: LEASE, digestKey: "another" });
        await other.attach({ tenantId: T, sessionId: S, clientId: "agent", versions: V1 });
        expect(await other.submit({ tenantId: T, sessionId: S, clientId: "agent", generation: g, seq: 1, action: text("once") })).toEqual({ status: "rejected", reason: "duplicate_conflict" });
        expect(r.env.applied).toHaveLength(1);
      });

      test("a second create of a live session is refused and does not free its profile for a stranger", async () => {
        const r = await rig();
        expect(await r.host.create({ tenantId: T, sessionId: S, profileId: "profile-1" })).toEqual({ ok: false, reason: "session_exists" });
        expect(await r.host.create({ tenantId: T, sessionId: "session-2", profileId: "profile-1" })).toEqual({ ok: false, reason: "profile_in_use" });
      });

      test("frame demand survives a reopen and a restore: the environment starts with it off and the host states it again", async () => {
        for (const incompatible of [false, true]) {
          const r = await rig({ incompatibleSnapshots: incompatible });
          const a = await r.host.attach({ tenantId: T, sessionId: S, clientId: "viewer", versions: V1, wantFrames: true });
          expect(a.ok && a.frameDemand).toBe(true);
          expect(r.env.frameDemand(R)).toBe(true);
          expect((await r.host.suspend(T, S)).ok).toBe(true);
          expect((await r.host.resume(T, S, { allowFresh: true })).ok).toBe(true);
          expect(r.env.frameDemand(R)).toBe(true);
        }
      });

      test("suspend writes the state and the snapshot reference in one conditional write, retries a lost one, and never shows `suspended` without a reference", async () => {
        const store = makeStore();
        const seen: { state: string; ref: string | null }[] = [];
        let lose = 2;
        const real = store.update.bind(store);
        store.update = async (t, s, v, next) => {
          if (next.state === "suspended" && lose-- > 0) return null; // a concurrent writer won
          seen.push({ state: next.state, ref: next.snapshotRef });
          return real(t, s, v, next);
        };
        const env = new ReferenceEnvironment();
        const host = new ComputerHost({ store, adapter: env, leaseMs: LEASE });
        await host.create({ tenantId: T, sessionId: S, profileId: "p" });
        expect((await host.suspend(T, S)).ok).toBe(true);
        const rec = await store.get(T, S);
        expect(rec).toMatchObject({ state: "suspended" });
        expect(rec!.snapshotRef).not.toBeNull();
        for (const w of seen) if (w.state === "suspended") expect(w.ref).not.toBeNull();
        expect((await host.resume(T, S)).ok).toBe(true);
      });

      test("a suspend whose final write never lands is reported busy, leaves `suspending`, and recover() makes it wakeable only by reopening", async () => {
        const store = makeStore();
        const real = store.update.bind(store);
        let block = true;
        store.update = async (t, s, v, next) => (block && next.state === "suspended" ? null : real(t, s, v, next));
        const host = new ComputerHost({ store, adapter: new ReferenceEnvironment(), leaseMs: LEASE });
        await host.create({ tenantId: T, sessionId: S, profileId: "p" });
        expect(await host.suspend(T, S)).toMatchObject({ ok: false, reason: "busy" });
        expect((await store.get(T, S))?.state).toBe("suspending");
        block = false;
        await host.recover();
        expect((await store.get(T, S))).toMatchObject({ state: "suspended", snapshotRef: null });
        expect(await host.resume(T, S)).toEqual({ ok: false, reason: "no_snapshot" });
        expect((await host.resume(T, S, { allowFresh: true })).ok).toBe(true);
      });
    });

    describe("capabilities and the environment's description", () => {
      test("the view carries what the environment really is", async () => {
        const r = await rig();
        const a = await r.attach("agent");
        expect(a.ok && a.state.environment).toEqual(r.env.descriptor());
      });

      test("a requirement the environment does not meet is refused with the fields named; nothing is created, claimed or started", async () => {
        const r = await rig({ create: false });
        const res = await r.host.create({ tenantId: T, sessionId: S, profileId: "p", requires: { isolation: "container", survivesHostUpdate: true } });
        expect(res).toMatchObject({ ok: false, reason: "requirements_unmet" });
        expect(!res.ok && res.detail).toContain("isolation");
        expect(!res.ok && res.detail).toContain("survivesHostUpdate");
        expect(await r.store.get(T, S)).toBeNull();
        expect(await r.store.claimProfile(T, "p", "x")).toBe("claimed");
        expect(r.env.floor(R)).toBeUndefined();
      });

      test("an unknown or malformed requirement is refused before anything starts, never read as met", async () => {
        const bad: unknown[] = [
          { isolation: "future-isolation" },
          { isolation: null },
          { isolation: 3 },
          { futurePolicy: true },
          { snapshots: "yes" },
          { survivesHostUpdate: 1 },
          { network: "open" },
          { network: [] },
          { network: ["wormhole"] },
          { hostFilesystem: ["unreal"] },
          { dataPlacement: "vm-disk" },
          [],
          "isolation",
          null,
        ];
        for (const requires of bad) {
          const r = await rig({ create: false });
          const res = await r.host.create({ tenantId: T, sessionId: S, profileId: "p", requires: requires as never });
          expect(res.ok).toBe(false);
          expect(!res.ok && res.reason).toBe("requirements_unmet");
          expect(await r.store.get(T, S)).toBeNull();
          expect(await r.store.claimProfile(T, "p", "x")).toBe("claimed");
          expect(r.env.floor(R)).toBeUndefined();
        }
      });

      test("a requirement the environment meets lets the session open", async () => {
        const r = await rig({ create: false });
        expect((await r.host.create({ tenantId: T, sessionId: S, profileId: "p", requires: { isolation: "process", snapshots: true } })).ok).toBe(true);
      });
    });

    describe("the requirements a session was opened with bind its later starts", () => {
      const STRONG: EnvironmentDescriptor = {
        family: "oci",
        isolation: "container",
        dataPlacement: "platform-volume",
        lifecycle: { survivesHostUpdate: true, snapshots: true, executorReplaceable: true },
        reach: { network: "none", hostFilesystem: "none" },
      };
      const REQ = { isolation: "container", hostFilesystem: ["none"], network: ["none"], snapshots: true, dataPlacement: ["platform-volume"] } as const;
      const hostOver = (r: { store: SessionStore }, env: ReferenceEnvironment) => new ComputerHost({ store: r.store, adapter: env, digestKey: "test-digest-key", newId: () => crypto.randomUUID() });
      /** A session opened with REQ on a strong environment, then put to sleep; returns the strong environment and the store. */
      async function sleeping() {
        const r = await rig({ create: false, descriptor: STRONG });
        expect((await r.host.create({ tenantId: T, sessionId: S, profileId: "p", requires: REQ })).ok).toBe(true);
        await r.host.restrictClient(T, S, "agent", ["clipboard"]);
        expect(await r.host.suspend(T, S)).toEqual({ ok: true });
        return r;
      }

      test("another process with a weaker environment cannot restore or reopen the session, even with allowFresh; nothing is called, nothing is lost", async () => {
        const r = await sleeping();
        const before = await r.store.get(T, S);
        const weak = new ReferenceEnvironment(); // isolation "process"
        const h2 = hostOver(r, weak);
        await h2.recover();
        let calls = 0;
        const rs = weak.restore.bind(weak), st = weak.start.bind(weak);
        weak.restore = async (x) => (calls++, rs(x));
        weak.start = async (x) => (calls++, st(x));
        for (const allowFresh of [false, true]) {
          const res = await h2.resume(T, S, { allowFresh });
          expect(res).toMatchObject({ ok: false, reason: "requirements_unmet" });
          expect(!res.ok && res.detail).toContain("isolation");
        }
        expect(calls).toBe(0);
        const after = await r.store.get(T, S);
        expect(after).toEqual(before); // state, snapshot reference, rights, requirements: untouched
        expect(await r.store.claimProfile(T, "p", "other")).toBe("in_use"); // the profile is still the session's
        // The compatible environment can still wake it, with the snapshot and the narrowed right intact.
        const again = hostOver(r, r.env);
        expect(await again.resume(T, S)).toEqual({ ok: true, continuity: "process" });
        await again.attach({ tenantId: T, sessionId: S, clientId: "agent", versions: V1 });
        const g = await again.acquireInput({ tenantId: T, sessionId: S, clientId: "agent", kind: "agent" });
        if (!g.ok) throw new Error("acquire");
        expect(await again.submit({ tenantId: T, sessionId: S, clientId: "agent", generation: g.generation, seq: 1, action: { type: "clipboard-set", text: "x" } })).toEqual({ status: "rejected", reason: "not_permitted" });
      });

      test("each weakened guarantee is refused on its own: isolation, network, host filesystem, data placement, snapshots", async () => {
        const weakened: [string, Partial<EnvironmentDescriptor>][] = [
          ["isolation", { isolation: "process" }],
          ["network", { reach: { network: "open", hostFilesystem: "none" } }],
          ["network unknown", { reach: { network: "unknown", hostFilesystem: "none" } }],
          ["filesystem", { reach: { network: "none", hostFilesystem: "full" } }],
          ["filesystem unknown", { reach: { network: "none", hostFilesystem: "unknown" } }],
          ["placement", { dataPlacement: "phone" }],
          ["off the isolation scale", { isolation: null, dataPlacement: "platform-volume" }],
          ["snapshots", { lifecycle: { ...STRONG.lifecycle, snapshots: false } }],
        ];
        for (const [name, change] of weakened) {
          const r = await sleeping();
          const env = new ReferenceEnvironment({ descriptor: { ...STRONG, ...change } });
          const res = await hostOver(r, env).resume(T, S, { allowFresh: true });
          expect([name, res.ok && "resumed"]).toEqual([name, false]);
          expect(!res.ok && res.reason).toBe("requirements_unmet");
          expect((await r.store.get(T, S))?.state).toBe("suspended");
        }
      });

      test("a stronger or equal environment is accepted: requirements are matched, a change of adapter is not forbidden", async () => {
        const r = await sleeping();
        const stronger = new ReferenceEnvironment({ descriptor: { ...STRONG, isolation: "microvm", family: "kvm" } });
        const res = await hostOver(r, stronger).resume(T, S, { allowFresh: true });
        expect(res).toMatchObject({ ok: true, continuity: "reopened" }); // no snapshot of its own: reopened from the profile, as asked
      });

      test("a session opened with no requirements stays free to move; an older record without the field is read as «none asked», not guessed", async () => {
        const r = await rig({ descriptor: STRONG });
        expect((await r.store.get(T, S))?.requires).toBeNull();
        await r.host.suspend(T, S);
        const res = await hostOver(r, new ReferenceEnvironment()).resume(T, S, { allowFresh: true });
        expect(res.ok).toBe(true);
      });

      test("the requirements are stored as a copy: changing the caller's object later does not loosen them", async () => {
        const r = await rig({ create: false, descriptor: STRONG });
        const req: { isolation: "container" | "process" } = { isolation: "container" };
        await r.host.create({ tenantId: T, sessionId: S, profileId: "p", requires: req });
        req.isolation = "process";
        expect((await r.store.get(T, S))?.requires).toEqual({ isolation: "container" });
      });

      test("a requirement this build cannot read (written by a newer one) refuses the wake instead of being skipped", async () => {
        const r = await sleeping();
        const rec = (await r.store.get(T, S))!;
        const { version, ...rest } = rec;
        await r.store.update(T, S, version, { ...rest, requires: { ...REQ, futurePolicy: true } as never });
        const res = await hostOver(r, r.env).resume(T, S, { allowFresh: true });
        expect(res).toMatchObject({ ok: false, reason: "requirements_unmet" });
        expect(!res.ok && res.detail).toContain("unknown_requirement");
      });
    });

    describe("rights per client", () => {
      test("a withdrawn capability is refused with `not_permitted` for that client only; its other rights and other clients are untouched", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        expect(await r.host.restrictClient(T, S, "agent", ["clipboard"])).toEqual({ ok: true });
        expect(await r.send("agent", g, 1, { type: "clipboard-set", text: "secret" })).toEqual({ status: "rejected", reason: "not_permitted" });
        expect((await r.send("agent", g, 2, text("ok"))).status).toBe("applied");
        expect(r.env.applied.map((a) => a.action.type)).toEqual(["text"]);
      });

      test("the narrowing outlives a reconnect, a host restart and a restore; lifting it is explicit", async () => {
        const r = await rig();
        await r.join("agent", "agent");
        await r.host.restrictClient(T, S, "agent", ["clipboard"]);
        const next = r.restart();
        await r.attach("agent", next);
        const g1 = await next.acquireInput({ tenantId: T, sessionId: S, clientId: "agent", kind: "agent" });
        if (!g1.ok) throw new Error("acquire");
        expect(await r.send("agent", g1.generation, 1, { type: "clipboard-set", text: "x" }, next)).toMatchObject({ status: "rejected", reason: "not_permitted" });
        expect((await next.suspend(T, S)).ok).toBe(true);
        expect((await next.resume(T, S)).ok).toBe(true);
        const g2 = await next.acquireInput({ tenantId: T, sessionId: S, clientId: "agent", kind: "agent" });
        if (!g2.ok) throw new Error("acquire");
        expect(await r.send("agent", g2.generation, 1, { type: "clipboard-set", text: "x" }, next)).toMatchObject({ status: "rejected", reason: "not_permitted" });
        await next.restrictClient(T, S, "agent", []);
        expect((await r.send("agent", g2.generation, 2, { type: "clipboard-set", text: "x" }, next)).status).toBe("applied");
      });

      test("withdrawing `frames` stops a watching client at once and keeps it from watching again", async () => {
        const r = await rig();
        await r.host.attach({ tenantId: T, sessionId: S, clientId: "viewer", versions: V1, wantFrames: true });
        expect(r.env.frameDemand(R)).toBe(true);
        await r.host.restrictClient(T, S, "viewer", ["frames"]);
        expect(r.env.frameDemand(R)).toBe(false);
        expect(await r.host.setViewing(T, S, "viewer", true)).toMatchObject({ ok: false, reason: "not_permitted" });
        const again = await r.host.attach({ tenantId: T, sessionId: S, clientId: "viewer", versions: V1, wantFrames: true });
        expect(again.ok && again.frameDemand).toBe(false);
      });

      test("another tenant's client cannot attach, restrict, revoke or submit against this session: it is unknown to them", async () => {
        const r = await rig();
        const g = await r.join("agent", "agent");
        expect(await r.host.attach({ tenantId: "tenant-other", sessionId: S, clientId: "agent", versions: V1 })).toEqual({ ok: false, reason: "unknown_session" });
        expect(await r.host.restrictClient("tenant-other", S, "agent", ["keyboard"])).toMatchObject({ ok: false, reason: "unknown_session" });
        expect(await r.host.revokeClient("tenant-other", S, "agent")).toMatchObject({ ok: false, reason: "unknown_session" });
        expect((await r.host.submit({ tenantId: "tenant-other", sessionId: S, clientId: "agent", generation: g, seq: 5, action: text("x") })).status).toBe("rejected");
        expect(r.env.applied).toHaveLength(0);
      });
    });
  });
}

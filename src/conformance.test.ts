// Author: Igor Gordienko
// The conformance suite against the reference environment (it must pass) and against adapters broken on purpose (each must fail the scenario that
// guards the broken behaviour). Without the second half the suite could pass a wrong adapter and nobody would know (test coverage).
import { describe, expect, test } from "bun:test";
import { CAPABILITIES } from "./contract.ts";
import { SCENARIOS, runConformance, type ConformanceSubject } from "./conformance.ts";
import { ReferenceEnvironment } from "./reference-environment.ts";
import type { ApplyResult, Fence, SessionRef } from "./adapter.ts";

const reference = (name = "reference", make: () => ReferenceEnvironment = () => new ReferenceEnvironment()): ConformanceSubject => ({
  name,
  create: make,
  readDocument: (a, ref) => (a as ReferenceEnvironment).document(ref),
  changeSurface: (a, ref) => (a as ReferenceEnvironment).change(ref, "!"),
});

const failed = async (subject: ConformanceSubject) => (await runConformance(subject)).filter((o) => o.status === "failed").map((o) => o.id);

describe("the suite accepts a correct adapter", () => {
  test("every scenario passes on the reference environment", async () => {
    const out = await runConformance(reference());
    expect(out.filter((o) => o.status !== "passed")).toEqual([]);
    expect(out).toHaveLength(SCENARIOS.length);
  });

  test("an adapter that cannot sleep passes too: the scenarios about sleeping hold vacuously and `capabilities` checks the declaration", async () => {
    expect(await failed(reference("process-only", () => new ReferenceEnvironment({ canSuspend: false })))).toEqual([]);
  });

  test("a scenario that needs something the subject did not give is skipped with its reason, not passed", async () => {
    const out = await runConformance({ name: "no-reader", create: () => new ReferenceEnvironment() });
    const skipped = out.filter((o) => o.status === "skipped");
    expect(skipped.map((o) => o.id)).toEqual(["observation-screen-change", "typed-state-survives-restore"]);
    expect(skipped.map((o) => o.detail)).toEqual(["the subject supplies no changeSurface", "the subject supplies no readDocument"]);
    expect(out.filter((o) => o.status === "failed")).toEqual([]);
  });
});

// Each broken adapter overrides one behaviour of the reference environment. The scenario named must fail; the others may too.
class Broken extends ReferenceEnvironment {
  restored = false;
  stopped = new Set<string>();
  constructor(
    private readonly bug: "no-fence" | "ignores-fence-call" | "applies-after-stop" | "start-forgets-floor" | "no-refence-after-restore" | "lies-about-suspend" | "shares-tenants" | "lies-descriptor" | "ignores-observation" | "undeclared-observe",
  ) {
    super(bug === "lies-about-suspend" ? { canSuspend: false } : {});
  }
  override capabilities() {
    if (this.bug === "lies-about-suspend") return new Set(CAPABILITIES);
    const caps = new Set(super.capabilities());
    if (this.bug === "undeclared-observe") caps.delete("observation");
    return caps;
  }
  // `shares-tenants` forgets the tenant: every call is addressed as one tenant, as an adapter keyed by session id alone would.
  private who(ref: SessionRef): SessionRef {
    return this.bug === "shares-tenants" ? { ...ref, tenantId: "one" } : ref;
  }
  override descriptor() {
    const d = super.descriptor();
    return this.bug === "lies-descriptor" ? { ...d, lifecycle: { ...d.lifecycle, snapshots: !d.lifecycle.snapshots } } : d;
  }
  override async apply(id: SessionRef, c: { action: import("./contract.ts").InputAction; fence: Fence; seq: number; observation?: string }): Promise<ApplyResult> {
    id = this.who(id);
    if (this.bug === "ignores-observation") return super.apply(id, { ...c, observation: undefined });
    if (this.bug === "no-fence") return super.apply(id, { ...c, fence: { epoch: 999, generation: 999 } });
    if (this.bug === "applies-after-stop" && this.stopped.has(id.sessionId)) return { ok: true };
    return super.apply(id, c);
  }
  override async fence(id: SessionRef, f: Fence): Promise<void> {
    id = this.who(id);
    if (this.bug === "ignores-fence-call") return;
    if (this.bug === "no-refence-after-restore" && this.restored) return;
    return super.fence(id, f);
  }
  override async stop(id: SessionRef): Promise<void> {
    this.stopped.add(id.sessionId);
    return super.stop(id);
  }
  override async start(s: { tenantId: string; sessionId: string; profileId: string; epoch: number }): Promise<void> {
    if (this.bug === "start-forgets-floor") (this as unknown as { live: Map<string, unknown> }).live.delete(`${s.tenantId}\u0000${s.sessionId}`);
    this.stopped.delete(s.sessionId);
    return super.start({ ...s, ...this.who(s) });
  }
  override async suspend(ref: SessionRef) {
    return super.suspend(this.who(ref));
  }
  override async restore(s: { tenantId: string; sessionId: string; snapshotRef: string; epoch: number }) {
    const r = await super.restore({ ...s, ...this.who(s) });
    this.restored = true;
    return r;
  }
}

describe("the suite rejects adapters that break the contract", () => {
  const cases: [ConstructorParameters<typeof Broken>[0], string[]][] = [
    ["no-fence", ["fence-refuses-lower", "fence-learned-from-commands", "host-waiting-command-fenced"]],
    // The host's own generation check still refuses the late command here (host-takeover-stale passes): the adapter's fence is the SECOND proof, and only
    // the scenarios that talk to the adapter directly, or hold a command inside it, can see it missing.
    ["ignores-fence-call", ["fence-refuses-lower", "host-waiting-command-fenced"]],
    ["applies-after-stop", ["stopped-never-applies"]],
    ["start-forgets-floor", ["start-keeps-floor"]],
    ["no-refence-after-restore", ["suspend-restore"]],
    ["lies-about-suspend", ["capabilities"]],
    ["shares-tenants", ["tenants-independent"]],
    ["lies-descriptor", ["descriptor-honest"]],
    // The host's seal still refuses the view from before a takeover; only the adapter's own check sees a screen that changed under the same owner.
    ["ignores-observation", ["observation-at-the-effect", "observation-screen-change"]],
    ["undeclared-observe", ["observation-declared"]],
  ];
  for (const [bug, expected] of cases) {
    test(`${bug}: fails ${expected.join(", ")}`, async () => {
      const got = await failed({ name: bug, create: () => new Broken(bug), readDocument: (a, ref) => (a as ReferenceEnvironment).document(ref), changeSurface: (a, ref) => (a as ReferenceEnvironment).change(ref, "!") });
      for (const id of expected) expect(got).toContain(id);
      // And it is not a blanket failure: the guard that does not concern this bug still passes.
      expect(got).not.toContain("frame-demand");
    });
  }
});

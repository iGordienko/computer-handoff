// Author: Igor Gordienko
import { expect, test } from "bun:test";
import { attachDevice, ATTENDED_VERSION, MemorySessionStore, ledgerKey, type LocalDevice, type DeviceAuthority } from "./index.ts";

const identity = { tenantId: "t", sessionId: "s", profileId: "p", deviceId: "d", clientId: "c", purpose: "test", destination: "local" };
const versions = { min: ATTENDED_VERSION, max: ATTENDED_VERSION };
const tap = { type: "tap", at: { x: 2, y: 1 } } as const;
function fixture() {
  const store = new MemorySessionStore();
  const surface = { app: "editor", window: "main", geometry: "portrait", revision: "a", width: 10, height: 20 };
  const state = { allowed: true, lost: false, inputs: 0, claims: 0, reads: 0, held: false, stop: () => {}, before: () => {} };
  const authority: DeviceAuthority = {
    allows: (_, right) => state.allowed && ("inventory" in right || right.app === "editor"),
    consume: (_, target) => { state.before(); return target.authorization === "approved"; },
  };
  const device: LocalDevice = {
    placement: "phone",
    capabilities: () => ({ fields: ["elements"], actions: ["tap", "invoke", "text", "activate"], limitations: [] }),
    foreground: () => surface,
    async inventory() { return { coverage: "complete", source: "fixture", reason: "", apps: [] }; },
    read: { elements() {
      state.reads++;
      return [
        { handle: "hidden", secure: true, label: "private", role: "password" },
        { handle: "size", role: "button", label: state.inputs ? "Grande" : "Klein", private: "private" },
      ];
    } },
    claim(stop) {
      if (state.held) return null;
      state.held = true;
      state.claims++;
      state.stop = stop;
      return {
        release() { state.held = false; },
        dispatch() {
          state.inputs++;
          if (state.lost) throw new Error("reply lost");
          return true;
        },
      };
    },
  };
  return { device, state, surface, store, open: (tenantId = "t") =>
    attachDevice({ ...identity, tenantId }, device, authority, { store, versions }) };
}
test("inventory needs no lease or capture and rechecks disclosure before returning", async () => {
  const { open, state, device } = fixture();
  delete device.claim;
  const s = await open();
  expect(s.discover().actions).toEqual([]);
  expect((await s.inventory()).coverage).toBe("complete");
  const pending = s.inventory();
  state.allowed = false;
  await expect(pending).rejects.toThrow("revoked");
  expect([state.claims, state.reads, state.inputs]).toEqual([0, 0, 0]);
  await s.stop();
});
test("local scoped invocations use the host ledger and require fresh evidence", async () => {
  const { open, state, store } = fixture();
  const s = await open();
  const generation = await s.acquire("editor");
  const first = s.observe("editor", "elements");
  expect(JSON.stringify(first)).not.toContain("private");
  const invoke = (seq: number, handle = "size") => s.act(seq, first.observation, "approved", { type: "invoke", handle });
  expect((await invoke(1, "hidden")).status).toBe("rejected");
  expect((await invoke(2)).status).toBe("applied");
  expect(await invoke(2)).toMatchObject({ replayed: true });
  expect(await invoke(2, "changed")).toMatchObject({ reason: "duplicate_conflict" });
  expect((await invoke(3)).status).toBe("rejected");
  expect(s.observe("editor", "elements").data[0]?.label).toBe("Grande");
  expect(state.inputs).toBe(1);
  const entry = await store.getLedger("t", "s", ledgerKey("c", generation, 2));
  expect(entry?.state).toBe("applied");
  expect(JSON.stringify(entry)).not.toContain("approved");
  await s.stop();
  expect(state.held).toBe(false);
  expect(await s.receipt(2)).toBe("applied");
});
test("reject a changed target, missing approval, wrong app and out-of-viewport input", async () => {
  const { open, state, surface } = fixture();
  const s = await open();
  await s.acquire("editor");
  const { observation } = s.observe("editor", "elements");
  expect((await s.act(1, observation, "wrong", tap)).status).toBe("rejected");
  expect((await s.act(2, observation, "approved", { type: "activate", app: "other" })).status).toBe("rejected");
  expect((await s.act(3, observation, "approved", { type: "tap", at: { x: 10, y: 0 } })).status).toBe("rejected");
  state.before = () => { surface.geometry = "landscape"; };
  expect((await s.act(4, observation, "approved", tap)).status).toBe("rejected");
  expect(state.inputs).toBe(0);
  await s.stop();
});
test("a fresh observation of a second authorized app cannot move an input lease", async () => {
  const { device, state, surface, store } = fixture();
  const authority = { allows: () => true, consume: () => true };
  const s = await attachDevice(identity, device, authority, { store, versions });
  await s.acquire("editor");
  surface.app = "viewer";
  const other = s.observe("viewer", "elements");
  expect((await s.act(1, other.observation, "approved", tap)).status).toBe("rejected");
  expect(state.inputs).toBe(0);
  surface.app = "editor";
  const fresh = s.observe("editor", "elements");
  expect((await s.act(2, fresh.observation, "approved", tap)).status).toBe("applied");
  expect(state.inputs).toBe(1);
  await s.stop();
});

test("another tenant cannot claim the seat and physical takeover beats delayed input", async () => {
  const { open, state } = fixture();
  const a = await open(), b = await open("second");
  await a.acquire("editor");
  await expect(b.acquire("editor")).rejects.toThrow("held_by_other");
  const pending = a.act(1, a.observe("editor", "elements").observation, "approved", tap);
  state.stop();
  expect(state.held).toBe(false);
  await b.acquire("editor");
  expect((await pending).status).toBe("rejected");
  expect(state.inputs).toBe(0);
  expect(() => a.observe("editor", "elements")).toThrow();
  await Promise.all([a.stop(), b.stop()]);
});
test("lost response never repeats input under a new sequence before reconciliation", async () => {
  const { open, state } = fixture();
  const s = await open();
  await s.acquire("editor");
  state.lost = true;
  const first = s.observe("editor", "elements");
  const send = () => s.act(1, first.observation, "approved", { type: "text", text: "private" });
  expect((await send()).status).toBe("unknown");
  expect((await send()).status).toBe("unknown");
  const readback = s.observe("editor", "elements");
  expect((await s.act(2, readback.observation, "approved", tap)).status).toBe("rejected");
  expect(state.inputs).toBe(1);
  await expect(s.reconcile(1, "effect_observed", first.observation)).rejects.toThrow("fresh observation");
  expect((await s.reconcile(1, "effect_observed", readback.observation)).ok).toBe(true);
  expect(await s.receipt(1)).toBe("applied");
  await s.stop();
});

import { phoneInventory, desktopInventory } from "./inventory.ts";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("mobile inventory excludes timestamps and never confuses a denied enumeration with an empty phone", async () => {
  const ios = phoneInventory({ platform: "ios", listApps: async () => ({
    source: "opened_history", apps: [{ name: "Reader", bundle_id: "reader", last_opened: "private" }],
  }) });
  const result = await ios.inventory!();
  expect(result.coverage).toBe("partial");
  expect(result.apps).toEqual([{ name: "Reader", id: "reader" }]);
  const android = phoneInventory({ platform: "android", visiblePackages: async () => [] });
  expect((await android.inventory!()).coverage).toBe("unknown");
});
test("Windows inventory includes shared and personal Start menu shortcuts without exposing paths", async () => {
  const home = await mkdtemp(join(tmpdir(), "attended-"));
  try {
    const roots = { ProgramData: join(home, "shared"), APPDATA: join(home, "personal") };
    for (const [name, dir] of Object.entries(roots)) {
      const menu = join(dir, "Microsoft", "Windows", "Start Menu", "Programs", "Tools");
      await mkdir(menu, { recursive: true });
      await writeFile(join(menu, name + ".lnk"), "private");
      await writeFile(join(menu, "ignored.exe"), "private");
    }
    const result = await desktopInventory("win32", home, roots).inventory!();
    expect(result.apps.map(app => app.name).sort()).toEqual(["APPDATA", "ProgramData"]);
    expect(JSON.stringify(result)).not.toContain(home);
    expect(result.coverage).toBe("partial");
  } finally { await rm(home, { recursive: true }); }
});
test("local launcher enumeration runs without reading or starting the application", async () => {
  const home = await mkdtemp(join(tmpdir(), "attended-"));
  try {
    const root = join(home, "applications");
    await mkdir(root);
    await writeFile(join(root, "Maps.desktop"), "private");
    const device = desktopInventory("linux", home, { XDG_DATA_HOME: home, XDG_DATA_DIRS: join(home, "missing") });
    const result = await device.inventory!();
    expect(result.apps.map(app => app.name)).toEqual(["Maps"]);
    expect(JSON.stringify(result)).not.toContain(home);
    expect(result.coverage).toBe("partial");
  } finally { await rm(home, { recursive: true }); }
});

import { localControls } from "./local-controls.ts";

test("a participating desktop view accepts typed text, verifies a fresh read and releases on local stop", async () => {
  let value = "Hello";
  let stopLocal = () => {};
  let showing = false;
  const device = localControls("client-device", () => ({
    surface: { app: "canvas", window: "main", revision: value, geometry: "normal", width: 100, height: 100 },
    controls: [{ handle: "caption", role: "textbox", label: value, focused: true,
      replaceText(text) { value = text; return true; } }],
  }), stop => { stopLocal = stop; showing = true; return () => { showing = false; }; });
  const session = await attachDevice(identity, device, {
    allows: () => true,
    consume: (_, target) => target.operation.type === "text" && target.operation.text === "こんにちは",
  }, { versions, store: new MemorySessionStore() });
  await session.acquire("canvas");
  expect(showing).toBe(true);
  const old = session.observe("canvas", "elements");
  expect((await session.act(1, old.observation, "card", { type: "text", text: "こんにちは" })).status).toBe("applied");
  expect(session.observe("canvas", "elements").data[0]?.label).toBe("こんにちは");
  stopLocal();
  expect(showing).toBe(false);
  await session.stop();
});

test("the base browser version cannot silently negotiate a seat and a lapsed lease drops input", async () => {
  const { device, state, store } = fixture();
  let time = 0;
  const authority = { allows: () => true, consume: () => true };
  const old = { major: 1, minor: 0 };
  await expect(attachDevice(identity, device, authority, { store, versions: { min: old, max: old } }))
    .rejects.toThrow("version_unsupported");
  const session = await attachDevice(identity, device, authority, { store, versions, now: () => time, leaseMs: 1000 });
  await session.acquire("editor");
  const seen = session.observe("editor", "elements");
  time = 1001;
  expect((await session.act(1, seen.observation, "approved", tap)).status).toBe("rejected");
  expect(state.held).toBe(false);
  expect(state.inputs).toBe(0);
  await session.stop();
});

// Author: Igor Gordienko
// The environment description and the selection rule: a requirement is met or refused with the fields named, never met «nearly» (no automatic
// downgrade of isolation; PROTOCOL.md).
import { describe, expect, test } from "bun:test";
import { selectEnvironment, unmetRequirements, type EnvironmentDescriptor } from "./descriptor.ts";

const base: EnvironmentDescriptor = {
  family: "oci",
  isolation: "container",
  dataPlacement: "platform-volume",
  lifecycle: { survivesHostUpdate: true, snapshots: false, executorReplaceable: true },
  reach: { network: "egress-proxy", hostFilesystem: "profile-only" },
};
const vm: EnvironmentDescriptor = { ...base, family: "kvm", isolation: "microvm", dataPlacement: "vm-disk", lifecycle: { ...base.lifecycle, snapshots: true } };
const device: EnvironmentDescriptor = { family: "client-device", isolation: null, dataPlacement: "client-device", lifecycle: { survivesHostUpdate: true, snapshots: false, executorReplaceable: false }, reach: { network: "open", hostFilesystem: "full" } };

describe("environment requirements", () => {
  test("no requirement is met by anything; each unmet field is named with what was needed and what is there", () => {
    expect(unmetRequirements(base, undefined)).toEqual([]);
    expect(unmetRequirements(base, { isolation: "microvm", snapshots: true })).toEqual([
      { field: "isolation", required: ">= microvm", actual: "container" },
      { field: "snapshots", required: "true", actual: "false" },
    ]);
  });

  test("a device of the person is off the isolation scale and never meets an isolation requirement, however weak", () => {
    expect(unmetRequirements(device, { isolation: "process" })[0]).toMatchObject({ field: "isolation" });
    expect(unmetRequirements(device, { dataPlacement: ["client-device", "phone"] })).toEqual([]);
  });

  test("a stronger isolation meets a weaker requirement", () => {
    expect(unmetRequirements(vm, { isolation: "container" })).toEqual([]);
  });

  test("selection takes the first candidate that meets everything, in the caller's order, and never the closest", () => {
    const a = { id: "a", descriptor: () => base };
    const b = { id: "b", descriptor: () => vm };
    expect(selectEnvironment([a, b], { isolation: "container" })).toMatchObject({ ok: true, chosen: a });
    expect(selectEnvironment([a, b], { isolation: "microvm" })).toMatchObject({ ok: true, chosen: b });
    const none = selectEnvironment([a], { isolation: "microvm" });
    expect(none.ok).toBe(false);
    expect(!none.ok && none.gaps[0]![0]!.field).toBe("isolation");
  });

  test("`unknown` reach is reported as such and meets no requirement, even a list holding every known value", () => {
    const dev: EnvironmentDescriptor = { ...device, reach: { network: "unknown", hostFilesystem: "unknown" } };
    expect(unmetRequirements(dev, { network: ["none", "egress-proxy", "open"] })).toEqual([{ field: "network", required: "none|egress-proxy|open", actual: "unknown" }]);
    expect(unmetRequirements(dev, { hostFilesystem: ["none"] })).toEqual([{ field: "hostFilesystem", required: "none", actual: "unknown" }]);
    expect(unmetRequirements(dev, { dataPlacement: ["client-device"] })).toEqual([]);
  });

  test("hostFilesystem is checked on a known value, both ways", () => {
    expect(unmetRequirements(base, { hostFilesystem: ["none", "profile-only"] })).toEqual([]);
    expect(unmetRequirements(base, { hostFilesystem: ["none"] })).toEqual([{ field: "hostFilesystem", required: "none", actual: "profile-only" }]);
    expect(unmetRequirements(device, { hostFilesystem: ["none", "profile-only"] })[0]).toMatchObject({ field: "hostFilesystem", actual: "full" });
  });

  test("a requirement asking for `unknown` itself is invalid, not satisfiable by an unknown environment", () => {
    const dev: EnvironmentDescriptor = { ...device, reach: { network: "unknown", hostFilesystem: "unknown" } };
    expect(unmetRequirements(dev, { network: ["unknown"] })[0]).toMatchObject({ field: "invalid_requirement" });
    expect(unmetRequirements(dev, { hostFilesystem: ["unknown"] })[0]).toMatchObject({ field: "invalid_requirement" });
  });

  test("a requirement from a later version (unknown key, unknown level) is never met, for any environment", () => {
    for (const d of [base, vm, device]) {
      expect(unmetRequirements(d, { futurePolicy: true } as never)[0]).toMatchObject({ field: "unknown_requirement", required: "futurePolicy" });
      expect(unmetRequirements(d, { isolation: "future-isolation" } as never)[0]).toMatchObject({ field: "invalid_requirement" });
      expect(unmetRequirements(d, { isolation: null } as never)[0]).toMatchObject({ field: "invalid_requirement" });
    }
    // The off-scale device (have = -1) must not pass an unrecognised level either (the `indexOf` = -1 pitfall).
    expect(unmetRequirements(device, { isolation: "future-isolation" } as never).length).toBeGreaterThan(0);
  });

  test("wrong types are refused: a string is not `true`, a scalar is not a list, a non-object is not a requirement", () => {
    expect(unmetRequirements(base, { snapshots: "false" } as never)[0]).toMatchObject({ field: "invalid_requirement" });
    expect(unmetRequirements(base, { network: "egress-proxy" } as never)[0]).toMatchObject({ field: "invalid_requirement" });
    expect(unmetRequirements(base, { network: [] } as never)[0]).toMatchObject({ field: "invalid_requirement" });
    for (const v of [null, "x", 1, []]) expect(unmetRequirements(base, v as never)[0]).toMatchObject({ field: "requires" });
  });

  test("an unrecognised level in the adapter's own descriptor meets no isolation requirement, and unknown extra properties are tolerated", () => {
    const odd = { ...base, isolation: "tee" as never, extra: { x: 1 } } as EnvironmentDescriptor;
    expect(unmetRequirements(odd, { isolation: "process" })[0]).toMatchObject({ field: "isolation" });
    expect(unmetRequirements(odd, { snapshots: false, dataPlacement: ["platform-volume"] })).toEqual([]);
  });

  test("an explicitly undefined optional field is the same as absent", () => {
    expect(unmetRequirements(base, { isolation: undefined, network: undefined })).toEqual([]);
  });
});

// Author: Igor Gordienko
// One description of what an environment really is, the same shape for a container, a microVM, a device the client connected, an Apostle host
// and local execution on a phone (no silent isolation downgrade;
// PROTOCOL.md).
//
// Motivation. The SDK hides the choice of environment from the client, but a client (and a person) must still be able to tell a throwaway
// process from a microVM, or a window on the person's own device from a cloud host: they differ in who can read the files and what an update
// does to the running programs. If a requirement could be met by quietly substituting a weaker environment, a request for «isolated» would
// silently run unisolated. So: the adapter states its descriptor, a request states what it requires, and the host refuses on a mismatch and
// names the field. Nothing is ever picked «closest».
// Rejected: deriving isolation from `kind` (a name says nothing about the configuration: a container with the host's socket mounted is not
// isolated); a single «score» (it hides which property is missing).
// What would change this: an environment whose isolation can change while it runs (then the descriptor becomes a value read per call).

/**
 * Ordered weakest to strongest; the order is about how much a hostile program in the session can reach, not about speed.
 * `process` = same kernel, same user namespace as the host (a test double or a plain process); `sandboxed-process` = same kernel with a
 * syscall/namespace sandbox; `container` = OCI with its own namespaces and cgroups; `microvm` = own kernel behind hardware virtualisation.
 * `client-device` and `phone` are not on the scale: the program runs on hardware the person owns, which is a different trust statement, so they
 * are compared by `dataPlacement`, never by rank (see `unmetRequirements`).
 */
export const ISOLATION_LEVELS = ["process", "sandboxed-process", "container", "microvm"] as const;
export type IsolationLevel = (typeof ISOLATION_LEVELS)[number];

/** Where the profile, the files and the application memory physically live while the session runs. */
export const DATA_PLACEMENTS = ["platform-volume", "vm-disk", "client-device", "apostle-host", "phone"] as const;
export type DataPlacement = (typeof DATA_PLACEMENTS)[number];

export const ENVIRONMENT_KINDS = ["oci", "kvm", "client-device", "apostle", "phone-local", "process"] as const;
export type EnvironmentKind = (typeof ENVIRONMENT_KINDS)[number];

export interface EnvironmentDescriptor {
  /** What sort of environment, for display and for the decision table; the SDK never branches on it. */
  family: EnvironmentKind;
  /** Null for the environments off the scale (a device or phone of the person). */
  isolation: IsolationLevel | null;
  dataPlacement: DataPlacement;
  lifecycle: {
    /** The running programs keep running while the host (control part) is replaced. */
    survivesHostUpdate: boolean;
    /** The memory of the programs can be saved and restored (`suspend`/`restore`), not only reopened from the profile. */
    snapshots: boolean;
    /** Another executor can take over the same profile after this one is lost (the profile outlives the executor). */
    executorReplaceable: boolean;
  };
  /** What a program inside may reach on its own. A claim the adapter makes; the isolation series check it. */
  reach: { network: NetworkReach; hostFilesystem: HostFilesystemReach };
}

/**
 * `unknown` is a first-class answer: a device the person connected may not tell the adapter what its network or the host's files are open to.
 * It never satisfies a requirement (not even a list that contains every known value) and is never rewritten to «open»/«full» or «none».
 */
export const NETWORK_REACH = ["none", "egress-proxy", "open", "unknown"] as const;
export type NetworkReach = (typeof NETWORK_REACH)[number];
export const HOST_FILESYSTEM_REACH = ["none", "profile-only", "full", "unknown"] as const;
export type HostFilesystemReach = (typeof HOST_FILESYSTEM_REACH)[number];

export interface EnvironmentRequirements {
  /** At least this isolation; an environment off the scale never meets it. */
  isolation?: IsolationLevel;
  /** One of these placements. */
  dataPlacement?: readonly DataPlacement[];
  survivesHostUpdate?: boolean;
  snapshots?: boolean;
  executorReplaceable?: boolean;
  network?: readonly NetworkReach[];
  /** One of these; an environment whose host-filesystem reach is `unknown` meets none of them. */
  hostFilesystem?: readonly HostFilesystemReach[];
}

const REQUIREMENT_KEYS = ["isolation", "dataPlacement", "survivesHostUpdate", "snapshots", "executorReplaceable", "network", "hostFilesystem"] as const;

const showValue = (v: unknown): string => {
  try {
    return typeof v === "string" ? JSON.stringify(v) : (JSON.stringify(v) ?? String(v));
  } catch {
    return String(v);
  }
};

export type RequirementGap = { field: string; required: string; actual: string };

/**
 * The fields of `req` the descriptor does not meet; empty means it meets all. Never partially substitutes.
 * The request comes from outside (a client, a later protocol version), so its shape is checked, not trusted: a key this version does not know,
 * a value of the wrong type and a value outside the known set are each a gap named `unknown_requirement` / `invalid_requirement`. They are never
 * skipped, and an unknown isolation is never read as the weakest level (`indexOf` = -1 would otherwise let it pass). The check stays here so
 * `create` refuses before anything is claimed or started.
 */
export function unmetRequirements(d: EnvironmentDescriptor, req: EnvironmentRequirements | undefined): RequirementGap[] {
  const gaps: RequirementGap[] = [];
  if (req === undefined) return gaps;
  if (req === null || typeof req !== "object" || Array.isArray(req)) return [{ field: "requires", required: "an object", actual: showValue(req) }];
  const r = req as Record<string, unknown>;
  for (const k of Object.keys(r)) {
    if (!(REQUIREMENT_KEYS as readonly string[]).includes(k)) gaps.push({ field: "unknown_requirement", required: k, actual: "this SDK version cannot check it; nothing is assumed met" });
  }
  const bad = (field: string, required: string) => gaps.push({ field: "invalid_requirement", required: `${field}: ${required}`, actual: showValue(r[field]) });
  const has = (k: string) => Object.prototype.hasOwnProperty.call(r, k) && r[k] !== undefined;
  if (has("isolation")) {
    const want = (ISOLATION_LEVELS as readonly unknown[]).indexOf(r.isolation);
    if (want < 0) bad("isolation", ISOLATION_LEVELS.join("|"));
    else {
      const have = d.isolation === null ? -1 : (ISOLATION_LEVELS as readonly unknown[]).indexOf(d.isolation);
      if (have < want) gaps.push({ field: "isolation", required: `>= ${r.isolation}`, actual: d.isolation === null ? "off-scale (runs on the person's own hardware)" : have < 0 ? `unrecognised level ${showValue(d.isolation)}` : String(d.isolation) });
    }
  }
  const oneOf = (field: string, known: readonly string[], actual: unknown, strict: boolean) => {
    if (!has(field)) return;
    const v = r[field];
    if (!Array.isArray(v) || v.length === 0 || v.some((x) => !known.includes(x as string) || (strict && x === "unknown"))) return bad(field, `a non-empty list of ${known.filter((x) => !strict || x !== "unknown").join("|")}`);
    if (actual === "unknown" || !v.includes(actual)) gaps.push({ field, required: v.join("|"), actual: String(actual) });
  };
  oneOf("dataPlacement", DATA_PLACEMENTS, d.dataPlacement, false);
  oneOf("network", NETWORK_REACH, d.reach.network, true);
  oneOf("hostFilesystem", HOST_FILESYSTEM_REACH, d.reach.hostFilesystem, true);
  const flag = (field: "survivesHostUpdate" | "snapshots" | "executorReplaceable") => {
    if (!has(field)) return;
    if (typeof r[field] !== "boolean") return bad(field, "a boolean");
    if (r[field] === true && d.lifecycle[field] !== true) gaps.push({ field, required: "true", actual: String(d.lifecycle[field]) });
  };
  flag("survivesHostUpdate");
  flag("snapshots");
  flag("executorReplaceable");
  return gaps;
}

/**
 * Picks the first candidate that meets every requirement, or none. Candidates are tried in the caller's order and never reordered by
 * «closeness»: when none fits the answer lists each candidate's gaps, so the person sees why and decides (no automatic downgrade).
 */
export function selectEnvironment<T extends { descriptor(): EnvironmentDescriptor }>(
  candidates: readonly T[],
  req: EnvironmentRequirements | undefined,
): { ok: true; chosen: T } | { ok: false; gaps: RequirementGap[][] } {
  const gaps = candidates.map((c) => unmetRequirements(c.descriptor(), req));
  const i = gaps.findIndex((g) => g.length === 0);
  return i >= 0 ? { ok: true, chosen: candidates[i]! } : { ok: false, gaps };
}

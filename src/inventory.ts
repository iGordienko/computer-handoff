// Author: Igor Gordienko
// Only names and identifiers cross the boundary. Launchers are evidence of
// visibility, never a proof of installation, use, or a complete system list.
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Inventory, LocalDevice } from "./attended.ts";

export function inventoryDevice(placement: LocalDevice["placement"], inventory: () => Promise<Inventory>): LocalDevice {
  return {
    placement, inventory,
    capabilities: () => ({ fields: [], actions: [], limitations: ["Inventory only. Use person-operated input."] }),
    foreground: () => null,
    read: {},
  };
}

function visible(source: string, apps: Inventory["apps"], reason: string): Inventory {
  return { source, apps, reason, coverage: apps.length ? "partial" : "unknown" };
}

// A paired transport supplies the result only. Never accept a URL, remote
// instructions, history timestamps or arbitrary RPC names from the caller.
export function phoneInventory(bridge:
  | { platform: "ios"; listApps: (params: { element_type: "all" }) => Promise<unknown> }
  | { platform: "android"; visiblePackages: () => Promise<unknown> }
): LocalDevice {
  return inventoryDevice("phone", async () => {
    const ios = bridge.platform === "ios";
    const raw = ios ? await bridge.listApps({ element_type: "all" }) : await bridge.visiblePackages();
    const response = raw as { source?: unknown; apps?: unknown } | null;
    const rows = ios ? response?.apps : raw;
    const apps: Inventory["apps"] = [];
    if (Array.isArray(rows)) for (const row of rows) {
      const id = ios ? row?.bundle_id : row?.packageName;
      const name = ios ? row?.name : row?.label;
      if (typeof id === "string" && id && typeof name === "string") apps.push({ id, name });
    }
    if (!ios) return visible("package-manager", apps, "Package visibility depends on the local profile and grants.");
    if (response?.source === "opened_history") return visible("opened_history", apps, "Previously opened apps only.");
    if (response?.source === "system") return visible("system", apps, "System enumeration may omit apps.");
    return visible("unavailable", [], "Check the paired runner and enumeration permission.");
  });
}

export function desktopInventory(platform = process.platform, home = homedir(), env: Record<string, string | undefined> = process.env): LocalDevice {
  const roots = platform === "darwin" ? ["/Applications", "/System/Applications", join(home, "Applications")]
    : platform === "win32" ? [env.ProgramData, env.APPDATA].flatMap(root =>
      root ? [join(root, "Microsoft", "Windows", "Start Menu", "Programs")] : [])
    : platform === "linux" ? [env.XDG_DATA_HOME || join(home, ".local/share"),
      ...(env.XDG_DATA_DIRS || "/usr/local/share:/usr/share").split(":").filter(Boolean)].map(root => join(root, "applications"))
    : [];
  const suffix = platform === "darwin" ? ".app" : platform === "win32" ? ".lnk" : ".desktop";
  if (!roots.length) throw new Error("unsupported: supply a local inventory source");
  return inventoryDevice("client-device", async () => {
    const apps: Inventory["apps"] = [];
    for (const [index, root] of roots.entries()) {
      // Do not follow links or open executable files. Root indices keep home paths local.
      try {
        for (const item of await readdir(root, { withFileTypes: true, recursive: platform === "win32" })) {
          if (!item.name.toLowerCase().endsWith(suffix) || (platform === "darwin" ? !item.isDirectory() : !item.isFile())) continue;
          const relative = join(item.parentPath || root, item.name).slice(root.length);
          apps.push({ id: String(index) + relative, name: item.name.slice(0, -suffix.length) });
        }
      } catch { /* Missing and denied directories both leave coverage unproven. */ }
    }
    return visible("local-launchers", apps, "Visible launcher names only. Locations can be missing or inaccessible.");
  });
}

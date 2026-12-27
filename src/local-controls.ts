// Author: Igor Gordienko
// Participating apps can bind their own accessible controls without global OS
// capture or synthetic pointer events. This path cannot control other apps.
import { sameDeviceSurface, type LocalDevice, type Surface } from "./attended.ts";

export interface LocalPanel {
  surface: Surface;
  controls: readonly {
    handle: string;
    role: string;
    label: string;
    secure?: boolean;
    invoke?: () => boolean;
    replaceText?: (text: string) => boolean;
    focused?: boolean;
  }[];
}

// Create once at the local UI owner. Every client of the same view shares it.
// The view provides an atomic snapshot and installs the stop affordance before
// returning a disposer. A null snapshot conceals an inactive or protected view.
export function localControls(
  placement: LocalDevice["placement"],
  panel: () => LocalPanel | null,
  attend: (stop: () => void) => (() => void) | null,
): LocalDevice {
  let occupied = false;
  function matching(expected: Surface) {
    const current = panel();
    if (!current) return null;
    if (!sameDeviceSurface(expected, current.surface)) return null;
    return current.controls.filter(c => !c.secure);
  }
  return {
    placement,
    capabilities() {
      const current = panel();
      const controls = current?.controls.filter(c => !c.secure) ?? [];
      const actions: ReturnType<LocalDevice["capabilities"]>["actions"] = [];
      if (controls.some(c => c.invoke)) actions.push("invoke");
      if (controls.some(c => c.focused && c.replaceText)) actions.push("text");
      return { actions, fields: current ? ["elements"] : [], limitations: ["Participating foreground view only."] };
    },
    foreground: () => panel()?.surface ?? null,
    read: { elements(surface) {
      const controls = matching(surface);
      if (!controls || new Set(controls.map(c => c.handle)).size !== controls.length) return null;
      return controls.map(({ handle, role, label }) => ({ handle, role, label }));
    } },
    claim(stop) {
      if (occupied) return null;
      occupied = true;
      let dispose;
      try { dispose = attend(stop); } catch (error) { occupied = false; throw error; }
      if (!dispose) { occupied = false; return null; }
      let held = true;
      return {
        release() {
          if (!held) return;
          held = false;
          dispose();
          occupied = false;
        },
        dispatch(surface, operation) {
          const controls = matching(surface);
          if (!held || !controls) return false;
          if (operation.type === "invoke") {
            const targets = controls.filter(c => c.handle === operation.handle);
            return targets.length === 1 && targets[0]?.invoke?.() === true;
          }
          if (operation.type !== "text") return false;
          const focused = controls.filter(c => c.focused);
          return focused.length === 1 && focused[0]?.replaceText?.(operation.text) === true;
        },
      };
    },
  };
}

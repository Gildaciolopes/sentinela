/**
 * Decide whether the landing page shows the 3D device or the static drawing. Pure: the browser
 * facts come in through `Capabilities`, so the rules are unit-tested without a browser.
 */

export interface Capabilities {
  reducedMotion: boolean;
  webgl: boolean;
  saveData: boolean;
  /** `navigator.deviceMemory` in GB; undefined where the browser does not report it. */
  deviceMemory?: number;
  /** `navigator.hardwareConcurrency`; undefined when unknown. */
  hardwareConcurrency?: number;
}

export type StaticReason = 'reduced-motion' | 'no-webgl' | 'save-data' | 'low-memory' | 'low-cores';

export type DeviceMode = { mode: '3d' } | { mode: 'static'; reason: StaticReason };

export function decideDeviceMode(c: Capabilities): DeviceMode {
  if (c.reducedMotion) return { mode: 'static', reason: 'reduced-motion' };
  if (!c.webgl) return { mode: 'static', reason: 'no-webgl' };
  if (c.saveData) return { mode: 'static', reason: 'save-data' };
  if (c.deviceMemory !== undefined && c.deviceMemory <= 2) {
    return { mode: 'static', reason: 'low-memory' };
  }
  if (c.hardwareConcurrency !== undefined && c.hardwareConcurrency <= 2) {
    return { mode: 'static', reason: 'low-cores' };
  }
  return { mode: '3d' };
}

interface NavigatorLike {
  deviceMemory?: number;
  hardwareConcurrency?: number;
  connection?: { saveData?: boolean };
}

export function detectWebgl(): boolean {
  try {
    const canvas = document.createElement('canvas');
    return Boolean(canvas.getContext('webgl2') ?? canvas.getContext('webgl'));
  } catch {
    return false;
  }
}

/** Read the facts from the browser. Only call on the client. */
export function readCapabilities(
  nav: NavigatorLike = navigator,
  matchMedia: (q: string) => { matches: boolean } = (q) => window.matchMedia(q),
  hasWebgl: () => boolean = detectWebgl,
): Capabilities {
  return {
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    webgl: hasWebgl(),
    saveData: nav.connection?.saveData === true,
    deviceMemory: nav.deviceMemory,
    hardwareConcurrency: nav.hardwareConcurrency,
  };
}

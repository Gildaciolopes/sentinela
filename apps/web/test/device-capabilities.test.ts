import { describe, expect, it } from 'vitest';

import {
  decideDeviceMode,
  readCapabilities,
  type Capabilities,
} from '../src/lib/device-capabilities';

const strong: Capabilities = {
  reducedMotion: false,
  webgl: true,
  saveData: false,
  deviceMemory: 8,
  hardwareConcurrency: 8,
};

describe('decideDeviceMode', () => {
  it('uses 3D on a capable device', () => {
    expect(decideDeviceMode(strong)).toEqual({ mode: '3d' });
  });

  it('uses 3D when memory and cores are not reported (Safari, Firefox)', () => {
    expect(
      decideDeviceMode({ ...strong, deviceMemory: undefined, hardwareConcurrency: undefined }),
    ).toEqual({ mode: '3d' });
  });

  it.each([
    [{ reducedMotion: true }, 'reduced-motion'],
    [{ webgl: false }, 'no-webgl'],
    [{ saveData: true }, 'save-data'],
    [{ deviceMemory: 2 }, 'low-memory'],
    [{ deviceMemory: 1 }, 'low-memory'],
    [{ hardwareConcurrency: 2 }, 'low-cores'],
    [{ hardwareConcurrency: 1 }, 'low-cores'],
  ] as const)('falls back to the static drawing for %j', (patch, reason) => {
    expect(decideDeviceMode({ ...strong, ...patch })).toEqual({ mode: 'static', reason });
  });

  it('keeps 3D at the boundary just above the limits', () => {
    expect(decideDeviceMode({ ...strong, deviceMemory: 4, hardwareConcurrency: 4 }).mode).toBe(
      '3d',
    );
  });

  it('reports reduced motion first when several reasons apply', () => {
    expect(
      decideDeviceMode({ ...strong, reducedMotion: true, webgl: false, saveData: true }),
    ).toEqual({ mode: 'static', reason: 'reduced-motion' });
  });
});

describe('readCapabilities', () => {
  it('reads the browser facts through injected sources', () => {
    const caps = readCapabilities(
      { deviceMemory: 4, hardwareConcurrency: 6, connection: { saveData: true } },
      (q) => ({ matches: q.includes('reduce') }),
      () => true,
    );
    expect(caps).toEqual({
      reducedMotion: true,
      webgl: true,
      saveData: true,
      deviceMemory: 4,
      hardwareConcurrency: 6,
    });
  });

  it('treats a missing connection API as no data saver', () => {
    const caps = readCapabilities(
      {},
      () => ({ matches: false }),
      () => false,
    );
    expect(caps.saveData).toBe(false);
    expect(caps.webgl).toBe(false);
  });
});

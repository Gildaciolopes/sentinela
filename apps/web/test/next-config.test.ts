import { describe, expect, it } from 'vitest';

import config from '../next.config';

describe('next.config headers', () => {
  it('serves the versioned 3D model as immutable glTF binary', async () => {
    const rules = await config.headers!();
    const rule = rules.find((r) => r.source === '/models/:file*');
    expect(rule).toBeDefined();
    const byKey = Object.fromEntries(rule!.headers.map((h) => [h.key, h.value]));
    expect(byKey['Cache-Control']).toBe('public, max-age=31536000, immutable');
    expect(byKey['Content-Type']).toBe('model/gltf-binary');
  });

  it('keeps the security headers on every path', async () => {
    const rules = await config.headers!();
    const all = rules.find((r) => r.source === '/:path*');
    expect(all?.headers.map((h) => h.key)).toContain('Content-Security-Policy');
  });
});

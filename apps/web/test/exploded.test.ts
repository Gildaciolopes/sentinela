import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  PARTS,
  PART_IDS,
  partOffset,
  stepSpring,
  storyState,
  windowProgress,
} from '../src/lib/exploded';

describe('parts table', () => {
  it('has one entry per part id, in order, with windows inside 0..1', () => {
    expect(PARTS.map((p) => p.id)).toEqual([...PART_IDS]);
    for (const p of PARTS) {
      expect(p.window[0]).toBeGreaterThanOrEqual(0);
      expect(p.window[1]).toBeLessThanOrEqual(1);
      expect(p.window[0]).toBeLessThan(p.window[1]);
    }
  });

  it('opens the parts in label order', () => {
    const starts = PARTS.map((p) => p.window[0]);
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
  });
});

describe('partOffset', () => {
  it('is zero when assembled and full travel when open', () => {
    const lid = PARTS[0]!;
    expect(partOffset(lid, 0)).toEqual([0, 0, 0]);
    expect(partOffset(lid, 1)).toEqual([0, lid.distance, 0]);
  });

  it('eases (smoothstep) inside the window and is monotonic', () => {
    const lid = PARTS[0]!;
    expect(windowProgress(0.1, lid.window)).toBeCloseTo(0.5, 10);
    let previous = 0;
    for (let p = 0; p <= 1; p += 0.05) {
      const y = partOffset(lid, p)[1];
      expect(y).toBeGreaterThanOrEqual(previous);
      previous = y;
    }
  });
});

describe('storyState', () => {
  const blocks = [0, 1, 2, 3, 4, 5].map((i) => ({ top: 400 + i * 400, height: 400 }));

  it('is assembled with no label before the reading line reaches the first block', () => {
    expect(storyState(300, blocks)).toEqual({ active: -1, explosion: 0 });
  });

  it('activates blocks in order and advances the explosion by 1/count per block', () => {
    expect(storyState(400, blocks)).toEqual({ active: 0, explosion: 0 });
    const mid = storyState(600, blocks);
    expect(mid.active).toBe(0);
    expect(mid.explosion).toBeCloseTo(0.5 / 6, 10);
    const third = storyState(1300, blocks);
    expect(third.active).toBe(2);
    expect(third.explosion).toBeCloseTo((2 + 0.25) / 6, 10);
  });

  it('stays fully open past the last block and handles no blocks', () => {
    expect(storyState(5000, blocks)).toEqual({ active: 5, explosion: 1 });
    expect(storyState(100, [])).toEqual({ active: -1, explosion: 0 });
  });
});

describe('stepSpring', () => {
  it('settles on the target without exploding on a long frame', () => {
    let s = { value: 0, velocity: 0 };
    for (let i = 0; i < 240; i += 1) s = stepSpring(s, 1, 1 / 60);
    expect(s.value).toBeCloseTo(1, 3);
    expect(Math.abs(s.velocity)).toBeLessThan(0.001);
    const jump = stepSpring({ value: 0, velocity: 0 }, 1, 2);
    expect(Number.isFinite(jump.value)).toBe(true);
    expect(Math.abs(jump.value)).toBeLessThan(2);
  });
});

describe('sentinela-device.v1.glb', () => {
  const file = readFileSync(
    path.resolve(import.meta.dirname, '../public/models/sentinela-device.v1.glb'),
  );
  const jsonLength = file.readUInt32LE(12);
  const gltf = JSON.parse(file.subarray(20, 20 + jsonLength).toString('utf8')) as {
    nodes: { name?: string }[];
  };
  const names = gltf.nodes.map((n) => n.name);

  it('is a small binary glTF', () => {
    expect(file.subarray(0, 4).toString()).toBe('glTF');
    expect(file.length).toBeLessThan(300 * 1024);
  });

  it('has every node the exploded view moves, plus the fixed enclosure bottom', () => {
    for (const part of PARTS) for (const node of part.nodes) expect(names).toContain(node);
    expect(names).toContain('enclosure_bottom');
  });
});

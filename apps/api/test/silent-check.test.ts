import { describe, expect, it } from 'vitest';
import { SilentCheck } from '../src/ingest/silent-check.js';
import { DEVICE, FakeStore } from './ingest-fakes.js';

describe('SilentCheck', () => {
  it('asks for devices silent since now minus the limit and opens an alarm for each', async () => {
    const store = new FakeStore();
    store.silent = [DEVICE, { ...DEVICE, id: 'row-2', deviceId: 'sim-power-01' }];
    const now = new Date('2026-12-10T12:00:00Z');
    const opened = await new SilentCheck(store, 600).run(now);
    expect(opened).toBe(2);
    expect(store.cutoffs[0]?.toISOString()).toBe('2026-12-10T11:50:00.000Z');
    expect(store.opened.map((d) => d.deviceId)).toEqual(['sim-door-01', 'sim-power-01']);
  });

  it('counts only alarms actually opened (a device that spoke meanwhile is skipped)', async () => {
    const store = new FakeStore();
    store.silent = [DEVICE];
    store.openSilent = () => Promise.resolve('skipped');
    expect(await new SilentCheck(store, 600).run()).toBe(0);
  });

  it('one failing device does not stop the sweep', async () => {
    const store = new FakeStore();
    store.silent = [DEVICE, { ...DEVICE, id: 'row-2', deviceId: 'sim-power-01' }];
    const warnings: string[] = [];
    let n = 0;
    store.openSilent = (d) => {
      if (n++ === 0) return Promise.reject(new Error('deadlock'));
      store.opened.push(d);
      return Promise.resolve('opened');
    };
    const opened = await new SilentCheck(store, 600, { warn: (m) => warnings.push(m) }).run();
    expect(opened).toBe(1);
    expect(warnings[0]).toContain('sim-door-01');
  });
});

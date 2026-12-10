import { describe, expect, it } from 'vitest';
import {
  DigestPlanner,
  firstSite,
  type DigestSiteAlarms,
  type DigestStore,
  type DigestUser,
} from '../src/alerts/digest.js';
import type { QueuedNotification } from '../src/alerts/planner.js';
import type { SiteRef } from '../src/alerts/sweep-directory.js';
import { FakeMailQueue } from './alert-fakes.js';

const SITES: SiteRef[] = [
  { id: 'b-jardins', tenantId: 't1', timezone: 'America/Sao_Paulo' },
  { id: 'a-centro', tenantId: 't1', timezone: 'America/Sao_Paulo' },
  { id: 'c-praia', tenantId: 't1', timezone: 'America/Noronha' }, // UTC-2
  { id: 'x-other', tenantId: 't2', timezone: 'America/Sao_Paulo' },
];

class FakeDigestStore implements DigestStore {
  users_: Record<string, DigestUser[]> = {};
  alarms: DigestSiteAlarms[] = [];
  digests = new Set<string>();
  alarmsCalls: { siteIds: string[]; start: Date; end: Date }[] = [];
  private n = 0;

  sites() {
    return Promise.resolve(SITES);
  }
  users(tenantId: string) {
    return Promise.resolve(this.users_[tenantId] ?? []);
  }
  user(tenantId: string, id: string) {
    return Promise.resolve((this.users_[tenantId] ?? []).find((u) => u.id === id) ?? null);
  }
  hasDigest(tenantId: string, userId: string, date: string) {
    return Promise.resolve(this.digests.has(`${userId}/${date}`));
  }
  alarmsFor(_tenantId: string, siteIds: string[], start: Date, end: Date) {
    this.alarmsCalls.push({ siteIds, start, end });
    return Promise.resolve(this.alarms);
  }
  createDigest(tenantId: string, user: DigestUser, date: string) {
    const key = `${user.id}/${date}`;
    if (this.digests.has(key)) return Promise.resolve(null);
    this.digests.add(key);
    const row: QueuedNotification = { id: `d${++this.n}`, tenantId, kind: 'DIGEST' };
    return Promise.resolve(row);
  }
}

const owner: DigestUser = { id: 'owner', email: 'o@x.test', name: 'Owner', siteIds: null };
const admin: DigestUser = { id: 'admin', email: 'a@x.test', name: 'Admin', siteIds: ['a-centro'] };
const oneAlarm: DigestSiteAlarms[] = [
  {
    siteId: 'a-centro',
    siteName: 'Centro',
    alarms: [
      {
        code: 'DOOR_OPEN',
        deviceName: 'Câmara',
        channel: 0,
        openedAt: new Date('2026-12-09T15:00:00Z'),
        closedAt: null,
        openedInDay: true,
        closedInDay: false,
        ackedByName: null,
      },
    ],
  },
];

// 10:00 UTC on the 10th = 07:00 in São Paulo.
const SEVEN = new Date('2026-12-10T10:00:00Z');

describe('DigestPlanner', () => {
  it('creates one digest per owner and admin for the previous local day, none for others', async () => {
    const store = new FakeDigestStore();
    store.users_['t1'] = [owner, admin];
    store.alarms = oneAlarm;
    const queue = new FakeMailQueue();
    expect(await new DigestPlanner(store, queue).plan(SEVEN)).toBe(2);
    expect([...store.digests].sort()).toEqual(['admin/2026-12-09', 'owner/2026-12-09']);
    expect(queue.jobs.size).toBe(2);
  });

  it('running again in the same morning (hourly sweep) adds nothing', async () => {
    const store = new FakeDigestStore();
    store.users_['t1'] = [owner];
    store.alarms = oneAlarm;
    const queue = new FakeMailQueue();
    const planner = new DigestPlanner(store, queue);
    await planner.plan(SEVEN);
    expect(await planner.plan(new Date('2026-12-10T11:00:00Z'))).toBe(0);
    expect(await planner.plan(new Date('2026-12-10T12:00:00Z'))).toBe(0);
    expect(queue.jobs.size).toBe(1);
  });

  it('creates nothing outside the morning window', async () => {
    const store = new FakeDigestStore();
    store.users_['t1'] = [owner];
    store.alarms = oneAlarm;
    expect(
      await new DigestPlanner(store, new FakeMailQueue()).plan(new Date('2026-12-10T09:00:00Z')),
    ).toBe(0);
    expect(
      await new DigestPlanner(store, new FakeMailQueue()).plan(new Date('2026-12-10T15:00:00Z')),
    ).toBe(0);
  });

  it('skips days without alarms', async () => {
    const store = new FakeDigestStore();
    store.users_['t1'] = [owner];
    store.alarms = [{ siteId: 'a-centro', siteName: 'Centro', alarms: [] }];
    expect(await new DigestPlanner(store, new FakeMailQueue()).plan(SEVEN)).toBe(0);
    store.alarms = [];
    expect(await new DigestPlanner(store, new FakeMailQueue()).plan(SEVEN)).toBe(0);
  });

  it('a recipient with several sites gets one digest that covers all of them, in the first site time zone', async () => {
    const store = new FakeDigestStore();
    store.users_['t1'] = [owner]; // owner covers a-centro, b-jardins, c-praia
    store.alarms = oneAlarm;
    await new DigestPlanner(store, new FakeMailQueue()).plan(SEVEN);
    expect(store.alarmsCalls).toHaveLength(1);
    expect(store.alarmsCalls[0]?.siteIds.sort()).toEqual(['a-centro', 'b-jardins', 'c-praia']);
    // first site by id is a-centro (São Paulo): the day is 2026-12-09 local = 03:00Z to 03:00Z
    expect(store.alarmsCalls[0]?.start.toISOString()).toBe('2026-12-09T03:00:00.000Z');
  });

  it('only the recipient own tenant sites are used', async () => {
    const store = new FakeDigestStore();
    store.users_['t2'] = [{ ...owner, id: 'owner-b' }];
    store.alarms = oneAlarm;
    await new DigestPlanner(store, new FakeMailQueue()).plan(SEVEN);
    expect(store.alarmsCalls[0]?.siteIds).toEqual(['x-other']);
  });

  it('firstSite picks the smallest site id the recipient covers', () => {
    expect(
      firstSite(
        owner,
        SITES.filter((s) => s.tenantId === 't1'),
      )?.id,
    ).toBe('a-centro');
    expect(firstSite({ ...admin, siteIds: ['c-praia', 'b-jardins'] }, SITES)?.id).toBe('b-jardins');
    expect(firstSite({ ...admin, siteIds: [] }, SITES)).toBeNull();
  });

  it('compose builds the same day from the stored digest date; moot digests give null', async () => {
    const store = new FakeDigestStore();
    store.users_['t1'] = [admin];
    store.alarms = oneAlarm;
    const planner = new DigestPlanner(store, new FakeMailQueue());
    const mail = await planner.compose('t1', 'admin', '2026-12-09', 'https://app.example');
    expect(mail?.subject).toContain('Resumo de 09/12/2026');
    expect(store.alarmsCalls[0]?.start.toISOString()).toBe('2026-12-09T03:00:00.000Z');
    expect(await planner.compose('t1', 'ghost', '2026-12-09', 'https://app.example')).toBeNull();
    store.alarms = [];
    expect(await planner.compose('t1', 'admin', '2026-12-09', 'https://app.example')).toBeNull();
  });
});

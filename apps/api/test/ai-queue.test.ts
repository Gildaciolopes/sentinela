import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { AlarmChangeSink } from '../src/alerts/alerts.runtime.js';
import { AI_PRIORITY, AiQueueProducer } from '../src/ai/queue.js';

interface Added {
  name: string;
  data: unknown;
  opts: Record<string, unknown>;
}

function producer(fail = false) {
  const added: Added[] = [];
  const p = Object.create(AiQueueProducer.prototype) as AiQueueProducer;
  (p as unknown as { queue: unknown }).queue = {
    add: (name: string, data: unknown, opts: Record<string, unknown>) => {
      if (fail) return Promise.reject(new Error('redis down'));
      added.push({ name, data, opts });
      return Promise.resolve();
    },
  };
  return { p, added };
}

describe('AiQueueProducer', () => {
  it('queues one job per alarm (deterministic id), low priority, at most 3 attempts with backoff', async () => {
    const { p, added } = producer();
    await p.enqueueDiagnose({ tenantId: 't1', alarmId: 'a1' });
    expect(added[0]).toMatchObject({
      name: 'diagnose',
      data: { tenantId: 't1', alarmId: 'a1' },
      opts: { jobId: 'diagnose-a1', priority: AI_PRIORITY.diagnose, attempts: 3 },
    });
    expect(added[0]!.opts['backoff']).toMatchObject({ type: 'exponential' });
    expect(String(added[0]!.opts['jobId'])).not.toContain(':');
  });

  it('questions run before background work; weekly jobs are keyed by site and week', async () => {
    const { p, added } = producer();
    await p.enqueueQuestion({ tenantId: 't1', questionId: 'q1' });
    await p.enqueueWeekly({ tenantId: 't1', siteId: 's1', weekStart: '2026-12-07' });
    expect(added[0]!.opts['jobId']).toBe('question-q1');
    expect(added[1]!.opts['jobId']).toBe('weekly-s1-2026-12-07');
    expect(AI_PRIORITY.question).toBeLessThan(AI_PRIORITY.diagnose);
    expect(AI_PRIORITY.diagnose).toBeLessThan(AI_PRIORITY.weekly);
  });
});

describe('alarm announcement and the AI', () => {
  function sink(aiEnabled: boolean, aiFails = false) {
    const events: string[] = [];
    const s = Object.create(AlarmChangeSink.prototype) as AlarmChangeSink;
    Object.assign(s, {
      logger: { error: () => undefined, warn: () => undefined },
      aiEnabled,
      queue: { add: (name: string) => (events.push(`alarm-events:${name}`), Promise.resolve()) },
      bus: { publish: () => (events.push('bus'), Promise.resolve()) },
      ai: {
        enqueueDiagnose: () => {
          events.push('ai');
          return aiFails ? Promise.reject(new Error('redis down')) : Promise.resolve();
        },
      },
    });
    return { s, events };
  }

  it('queues the diagnosis only after the notification and live-update work, and only on open', async () => {
    const { s, events } = sink(true);
    await s.changed('opened', 't1', 'a1');
    expect(events).toEqual(['alarm-events:opened', 'bus', 'ai']);
    const closed = sink(true);
    await closed.s.changed('closed', 't1', 'a1');
    expect(closed.events).not.toContain('ai');
  });

  it('AI off: nothing is queued; AI queue down: the announcement still completes', async () => {
    const off = sink(false);
    await off.s.changed('opened', 't1', 'a1');
    expect(off.events).not.toContain('ai');
    const failing = sink(true, true);
    await expect(failing.s.changed('opened', 't1', 'a1')).resolves.toBeUndefined();
    expect(failing.events).toEqual(['alarm-events:opened', 'bus', 'ai']);
  });
});

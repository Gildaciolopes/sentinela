import { CAUSE_CATEGORIES, URGENCIES, type Question } from '@sentinela/schemas';
import { NextIntlClientProvider } from 'next-intl';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { DiagnosisBody } from '@/components/diagnosis-panel';
import {
  askErrorKey,
  confidencePercent,
  isGenerating,
  parseDiagnosisView,
  pollDecision,
  urgencyToken,
  POLL_TIMEOUT_MS,
  type DiagnosisView,
} from '@/lib/diagnosis';

import en from '../messages/en.json';
import ptBR from '../messages/pt-BR.json';

const diagnosis = {
  id: 'dg1',
  alarmId: 'a1',
  causeCategory: 'condenser_or_airflow',
  likelyCause: 'Dirty condenser',
  urgency: 'high',
  recommendedAction: 'Clean the condenser coil',
  confidence: 0.724,
  evidence: ['Temperature climbing 0.4 C/h'],
  model: 'claude-test',
  createdAt: '2026-12-10T10:01:00.000Z',
};

function render(view: DiagnosisView, openedAt: string, now: number, messages = en) {
  return renderToStaticMarkup(
    createElement(NextIntlClientProvider, {
      locale: 'en',
      messages,
      children: createElement(DiagnosisBody, { alarmId: 'a1', openedAt, view, now }),
    }),
  );
}

describe('urgency tokens', () => {
  it('maps critical and high to alarm, medium to warning, low to muted', () => {
    expect(urgencyToken('critical')).toBe('alarm');
    expect(urgencyToken('high')).toBe('alarm');
    expect(urgencyToken('medium')).toBe('warning');
    expect(urgencyToken('low')).toBe('muted');
  });
});

describe('polling', () => {
  const q = (status: Question['status']) => ({ status }) as Question;
  it('continues while pending and stops when settled or after 60 s', () => {
    expect(pollDecision(q('pending'), 2000)).toBe('continue');
    expect(pollDecision(null, 2000)).toBe('continue');
    expect(pollDecision(q('answered'), 2000)).toBe('done');
    expect(pollDecision(q('failed'), 2000)).toBe('done');
    expect(pollDecision(q('budget_exceeded'), 2000)).toBe('done');
    expect(pollDecision(q('pending'), POLL_TIMEOUT_MS)).toBe('timeout');
  });
  it('maps submit errors', () => {
    expect(askErrorKey(429, 'RATE_LIMITED')).toBe('rateLimit');
    expect(askErrorKey(429, 'AI_BUDGET_EXCEEDED')).toBe('budget');
    expect(askErrorKey(500, 'UNKNOWN')).toBe('generic');
  });
});

describe('diagnosis view', () => {
  it('parses ready, pending and unavailable bodies', () => {
    expect(parseDiagnosisView({ diagnosis }).kind).toBe('ready');
    expect(parseDiagnosisView({}).kind).toBe('pending');
    expect(parseDiagnosisView({ diagnosis: null }).kind).toBe('pending');
    expect(parseDiagnosisView({ diagnosis: { status: 'failed' } }).kind).toBe('unavailable');
    expect(parseDiagnosisView({ diagnosis: { status: 'budget_exceeded' } }).kind).toBe(
      'unavailable',
    );
    expect(parseDiagnosisView({ diagnosis: { nonsense: true } }).kind).toBe('unavailable');
  });
  it('rounds confidence to a clamped percentage', () => {
    expect(confidencePercent(0.724)).toBe(72);
    expect(confidencePercent(2)).toBe(100);
  });
  it('shows "generating" only for alarms opened less than 5 minutes ago', () => {
    const now = Date.parse('2026-12-10T10:10:00.000Z');
    expect(isGenerating('2026-12-10T10:08:00.000Z', now)).toBe(true);
    expect(isGenerating('2026-12-10T10:04:00.000Z', now)).toBe(false);
  });
});

describe('DiagnosisBody states', () => {
  const now = Date.parse('2026-12-10T10:10:00.000Z');
  it('renders a ready diagnosis with urgency, action, meter and disclaimer, without an owl', () => {
    const html = render({ kind: 'ready', diagnosis } as DiagnosisView, '2026-12-10T10:00:00Z', now);
    expect(html).toContain('data-testid="diagnosis-a1"');
    expect(html).toContain('data-urgency="high"');
    expect(html).toContain('data-testid="diagnosis-action-a1"');
    expect(html).toContain('Clean the condenser coil');
    expect(html).toContain('72%');
    expect(html).toContain('role="meter"');
    expect(html).toContain('Condenser or airflow');
    expect(html).toContain('confirm with a refrigeration technician');
    expect(html).not.toContain('<svg');
  });
  it('renders generating only for a fresh alarm, nothing for an old one', () => {
    expect(render({ kind: 'pending' }, '2026-12-10T10:08:00Z', now)).toContain(
      'Generating diagnosis',
    );
    expect(render({ kind: 'pending' }, '2026-12-10T08:00:00Z', now)).toBe('');
  });
  it('renders unavailable', () => {
    expect(render({ kind: 'unavailable' }, '2026-12-10T10:00:00Z', now)).toContain(
      'Diagnosis unavailable',
    );
  });
});

describe('labels', () => {
  it('have every cause category and urgency in both languages', () => {
    for (const messages of [en, ptBR]) {
      for (const c of CAUSE_CATEGORIES) {
        expect((messages.Ai.cause as Record<string, string>)[c], c).toBeTruthy();
      }
      for (const u of URGENCIES) {
        expect((messages.Ai.urgency as Record<string, string>)[u], u).toBeTruthy();
      }
    }
  });
});

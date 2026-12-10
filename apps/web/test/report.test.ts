import { afterEach, describe, expect, it, vi } from 'vitest';

import { GET } from '../src/app/api/[...path]/route';
import {
  failureKind,
  filenameFromDisposition,
  presetRange,
  rangeError,
  readReportFailure,
  reportUrl,
  todayIn,
} from '../src/lib/report';

describe('report periods', () => {
  it('7 and 30 days end today and include it', () => {
    expect(presetRange('7d', '2026-03-10')).toEqual({ from: '2026-03-04', to: '2026-03-10' });
    expect(presetRange('30d', '2026-03-10')).toEqual({ from: '2026-02-09', to: '2026-03-10' });
  });

  it('last month is the whole previous calendar month, across a year and in February', () => {
    expect(presetRange('last-month', '2026-03-10')).toEqual({
      from: '2026-02-01',
      to: '2026-02-28',
    });
    expect(presetRange('last-month', '2026-01-02')).toEqual({
      from: '2025-12-01',
      to: '2025-12-31',
    });
    expect(presetRange('last-month', '2028-03-31')).toEqual({
      from: '2028-02-01',
      to: '2028-02-29',
    });
  });

  it('every preset is accepted by the API rules (at most 31 days)', () => {
    for (const p of ['7d', '30d', 'last-month'] as const) {
      const r = presetRange(p, '2026-07-31');
      expect(rangeError(r.from, r.to), p).toBeNull();
    }
  });

  it('today is the date in the site time zone, not in UTC', () => {
    const now = new Date('2026-03-10T01:30:00Z');
    expect(todayIn('America/Sao_Paulo', now)).toBe('2026-03-09');
    expect(todayIn('UTC', now)).toBe('2026-03-10');
  });
});

describe('range validation', () => {
  it('accepts 1 to 31 days', () => {
    expect(rangeError('2026-03-01', '2026-03-01')).toBeNull();
    expect(rangeError('2026-03-01', '2026-03-31')).toBeNull();
  });

  it('flags 32 days, a reversed range, and empty or invalid dates', () => {
    expect(rangeError('2026-03-01', '2026-04-01')).toBe('tooLong');
    expect(rangeError('2026-03-05', '2026-03-04')).toBe('order');
    expect(rangeError('', '2026-03-04')).toBe('required');
    expect(rangeError('2026-03-01', '')).toBe('required');
    expect(rangeError('2026-02-30', '2026-03-04')).toBe('required');
  });

  it('builds the same-origin download URL with the UI locale', () => {
    expect(reportUrl({ siteId: 'abc', from: '2026-03-01', to: '2026-03-07', locale: 'en' })).toBe(
      '/api/reports/temperature.pdf?siteId=abc&from=2026-03-01&to=2026-03-07&locale=en',
    );
  });
});

describe('proxy and the PDF download', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('passes the binary body, type and Content-Disposition through untouched', async () => {
    // Every byte value, so any text re-encoding on the way would show.
    const bytes = new Uint8Array(256).map((_, i) => i);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Promise.resolve(
          new Response(bytes, {
            status: 200,
            headers: {
              'content-type': 'application/pdf',
              'content-disposition': 'attachment; filename="sentinela-x-2026-03-01-2026-03-07.pdf"',
              'cache-control': 'no-store',
            },
          }),
        ),
      ),
    );
    const res = await GET(
      new Request(
        'http://localhost:3000/api/reports/temperature.pdf?siteId=s&from=2026-03-01&to=2026-03-07&locale=en',
        { headers: { cookie: 'a=b' } },
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="sentinela-x-2026-03-01-2026-03-07.pdf"',
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
  });
});

describe('download failures', () => {
  const answer = (status: number, body?: unknown) => ({
    status,
    json: () =>
      body === undefined ? Promise.reject(new SyntaxError('no json')) : Promise.resolve(body),
  });

  it('maps the status to a kind', () => {
    expect(failureKind(422)).toBe('tooLarge');
    expect(failureKind(403)).toBe('forbidden');
    expect(failureKind(404)).toBe('notFound');
    expect(failureKind(429)).toBe('rateLimited');
    expect(failureKind(500)).toBe('other');
    expect(failureKind(401)).toBe('other');
  });

  it('carries the API message of a 4xx answer', async () => {
    const body = { statusCode: 422, code: 'VALIDATION', message: 'choose a shorter period' };
    expect(await readReportFailure(answer(422, body))).toEqual({
      kind: 'tooLarge',
      message: 'choose a shorter period',
    });
    expect(
      await readReportFailure(answer(429, { code: 'RATE_LIMITED', message: 'Too many requests' })),
    ).toEqual({ kind: 'rateLimited', message: 'Too many requests' });
    expect(await readReportFailure(answer(403, { message: 'Not allowed' }))).toEqual({
      kind: 'forbidden',
      message: 'Not allowed',
    });
  });

  it('falls back to no message for an unreadable body, an empty message or a server error', async () => {
    expect(await readReportFailure(answer(404))).toEqual({ kind: 'notFound', message: null });
    expect(await readReportFailure(answer(422, { message: '  ' }))).toEqual({
      kind: 'tooLarge',
      message: null,
    });
    expect(await readReportFailure(answer(500, { message: 'boom' }))).toEqual({
      kind: 'other',
      message: null,
    });
  });

  it('reads the file name of the attachment, and only a safe one', () => {
    expect(
      filenameFromDisposition('attachment; filename="sentinela-x-2026-03-01-2026-03-07.pdf"'),
    ).toBe('sentinela-x-2026-03-01-2026-03-07.pdf');
    expect(filenameFromDisposition('attachment; filename="../etc/passwd"')).toBeNull();
    expect(filenameFromDisposition(null)).toBeNull();
  });
});

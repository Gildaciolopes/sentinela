import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildTemperatureReport } from '../src/reports/build.js';
import { renderTemperatureReport } from '../src/reports/render.js';
import { FIXTURE_GENERATED_AT, fixtureInput, fixtureReport } from './report-fixture.js';
import { GOLDEN_DIR, GOLDEN_NAMES, goldenFiles } from './report-golden.js';
import { extractPdfText } from './report-text.js';

const golden = (name: string) => readFileSync(new URL(name, GOLDEN_DIR));
const REGENERATE = 'run `pnpm --filter @sentinela/api report:golden` after an intentional change';

describe('reference report', () => {
  it(`the PDF matches the committed reference byte for byte (${REGENERATE})`, async () => {
    const { pdf } = await goldenFiles();
    expect(pdf.equals(golden(GOLDEN_NAMES.pdf))).toBe(true);
  });

  it(`the extracted text matches the committed reference (${REGENERATE})`, async () => {
    const { text, textEn } = await goldenFiles();
    expect(text).toBe(golden(GOLDEN_NAMES.text).toString('utf8'));
    expect(textEn).toBe(golden(GOLDEN_NAMES.textEn).toString('utf8'));
  });

  it('the committed reference is a real PDF with the report content', async () => {
    const pdf = golden(GOLDEN_NAMES.pdf);
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const text = await extractPdfText(pdf);
    for (const expected of [
      'Padaria Centro',
      'Padaria Fresh Ltda',
      'America/Sao_Paulo',
      'Câmara fria 1',
      'Balcão expositor',
      'Maria Souza',
      '9,4 / 8,0',
      'Página 1 de 2',
      'Responsável',
      'Assinatura',
    ]) {
      expect(text).toContain(expected);
    }
  });

  it('is deterministic: the same input twice gives the same bytes', async () => {
    const a = await renderTemperatureReport(fixtureReport('pt-BR'), { compress: false });
    const b = await renderTemperatureReport(fixtureReport('pt-BR'), { compress: false });
    expect(a.equals(b)).toBe(true);
  });

  it('only the generation time moves the output: info dates and the header line', async () => {
    const later = buildTemperatureReport(
      fixtureInput('pt-BR', new Date(FIXTURE_GENERATED_AT.getTime() + 3_600_000)),
    );
    const a = await renderTemperatureReport(fixtureReport('pt-BR'), { compress: false });
    const b = await renderTemperatureReport(later, { compress: false });
    expect(a.equals(b)).toBe(false);
    expect(await extractPdfText(b)).toContain('04/03/2026 13:30');
  });

  it('the compressed output (what the API serves) carries the same text', async () => {
    const compressed = await renderTemperatureReport(fixtureReport('pt-BR'));
    expect(compressed.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(await extractPdfText(compressed)).toBe(golden(GOLDEN_NAMES.text).toString('utf8'));
  });

  it('A4 pages', async () => {
    const pdf = golden(GOLDEN_NAMES.pdf).toString('latin1');
    expect(pdf).toMatch(/\/MediaBox \[0 0 595\.28 841\.89\]/);
  });
});

describe('long reports', () => {
  it('31 days, many gaps and alarms flow over pages, repeat headers and number the footer', async () => {
    const base = fixtureInput('en');
    const readings = base.readings.filter((r) => r.deviceId === 'dev-camara').slice(0, 600);
    const report = buildTemperatureReport({
      ...base,
      from: '2026-03-01',
      to: '2026-03-31',
      readings,
      alarms: Array.from({ length: 60 }, (_, i) => ({
        ...base.alarms[0]!,
        openedAt: new Date(base.alarms[0]!.openedAt.getTime() + i * 3_600_000),
        closedAt: null,
      })),
    });
    expect(report.dayCount).toBe(31);
    const pdf = await renderTemperatureReport(report);
    const text = await extractPdfText(pdf);
    const pages = (text.match(/^# page \d+$/gm) ?? []).length;
    expect(pages).toBeGreaterThan(3);
    expect(text).toContain(`Page ${pages} of ${pages}`);
    expect(text).toContain('continued');
    expect(text).toContain('Signature');
  });
});

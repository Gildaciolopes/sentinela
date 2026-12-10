import { renderTemperatureReport } from '../src/reports/render.js';
import { fixtureReport } from './report-fixture.js';
import { extractPdfText } from './report-text.js';

/**
 * What the reference files must contain: the fixture rendered uncompressed (so the bytes do not
 * depend on the zlib build) and the text pdf.js extracts from it. Used by the test and by
 * `pnpm --filter @sentinela/api report:golden`, which writes them.
 */
export async function goldenFiles(): Promise<{ pdf: Buffer; text: string; textEn: string }> {
  const pdf = await renderTemperatureReport(fixtureReport('pt-BR'), { compress: false });
  const en = await renderTemperatureReport(fixtureReport('en'), { compress: false });
  return { pdf, text: await extractPdfText(pdf), textEn: await extractPdfText(en) };
}

export const GOLDEN_DIR = new URL('./fixtures/', import.meta.url);
export const GOLDEN_NAMES = {
  pdf: 'temperature-report.pdf',
  text: 'temperature-report.txt',
  textEn: 'temperature-report.en.txt',
} as const;

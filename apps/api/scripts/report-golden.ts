import { mkdirSync, writeFileSync } from 'node:fs';
import { GOLDEN_DIR, GOLDEN_NAMES, goldenFiles } from '../test/report-golden.js';

// Regenerates the reference temperature report (PDF and extracted text). Run it after an
// intentional change to the layout or the strings, then review the new files in the diff.
const files = await goldenFiles();
mkdirSync(GOLDEN_DIR, { recursive: true });
writeFileSync(new URL(GOLDEN_NAMES.pdf, GOLDEN_DIR), files.pdf);
writeFileSync(new URL(GOLDEN_NAMES.text, GOLDEN_DIR), files.text);
writeFileSync(new URL(GOLDEN_NAMES.textEn, GOLDEN_DIR), files.textEn);
console.log(
  `wrote ${GOLDEN_NAMES.pdf} (${files.pdf.length} bytes), ${GOLDEN_NAMES.text}, ${GOLDEN_NAMES.textEn}`,
);

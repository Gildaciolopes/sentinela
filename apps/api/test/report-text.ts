import { extractText, getDocumentProxy } from 'unpdf';

/** The text of a PDF, page by page, as the reference `.txt` files and the e2e check read it. */
export async function extractPdfText(pdf: Uint8Array): Promise<string> {
  const doc = await getDocumentProxy(new Uint8Array(pdf));
  const { text } = await extractText(doc, { mergePages: false });
  return text.map((page, i) => `# page ${i + 1}\n${page.trimEnd()}\n`).join('\n');
}

import { readFileSync } from 'node:fs';
import { z } from 'zod';

const PackageSchema = z.object({ version: z.string().min(1) });

/** Package version; `package.json` sits one level above both `src/` and `dist/`. */
export function readVersion(): string {
  const raw: unknown = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  return PackageSchema.parse(raw).version;
}

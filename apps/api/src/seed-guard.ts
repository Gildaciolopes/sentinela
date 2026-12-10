/** The seed creates users with a known password: it must never run against production. */
export function assertNotProduction(env: NodeJS.ProcessEnv = process.env): void {
  if (env['NODE_ENV'] === 'production') {
    throw new Error('Refusing to seed: NODE_ENV=production');
  }
}

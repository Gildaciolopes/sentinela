# apps/web

Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS 4, shadcn/ui. The dashboard and the
public site will live in this one app (route groups); today it holds the foundation and one page.

## What exists

- **Status page** (`/` in Portuguese, `/en` in English): product name, tagline, theme toggle,
  language switcher and a live panel with the overall state and Postgres, Redis and MQTT, polled
  every 5 s from `/api/status`. When the API is down the panel says so.
- **`/api/status`** (route handler): fetches `API_INTERNAL_URL/health` on the server (3 s timeout),
  validates it with `SystemStatusSchema` from `@sentinela/schemas` and always answers 200 with
  `{ reachable: true, system }` or `{ reachable: false }`. The browser never sees the API URL.
- **Semantic tokens** in `src/app/globals.css`, OKLCH, for light and dark: base, card, muted,
  border, primary, accent and three state families (`state-ok`, `state-warning`, `state-alarm`,
  each with `-foreground` and `-surface`). shadcn/ui variables and FluidUI's `--fluid-*` variables
  are mapped onto them. `test/tokens.test.ts` checks WCAG AA contrast for every pair in both themes.
- **Theming** with `next-themes`: follows the device preference, light when there is none, the
  choice is remembered (`sentinela-theme`) and applied before first paint.
- **i18n** with `next-intl`: `pt-BR` (default, no prefix) and `en` (`/en`); messages in `messages/`.
- **Motion**: FluidUI springs (`@usefluid/motion`) roll the latency readings; a global CSS rule and
  the springs themselves respect `prefers-reduced-motion`.
- **Fonts** self-hosted at build time from `@fontsource/*` (IBM Plex Sans, IBM Plex Mono, Doto), no
  runtime CDN. Doto only draws the one large reading.
- `src/app/[locale]/(dashboard)/layout.tsx` is a layout only, ready for the dashboard.

## Run

From the repository root:

```bash
pnpm install
pnpm --filter @sentinela/schemas build
pnpm --filter @sentinela/web dev          # http://localhost:3000 (PORT overrides)
pnpm --filter @sentinela/web test
pnpm --filter @sentinela/web typecheck
```

Environment: `API_INTERNAL_URL` (default `http://localhost:4000`), read at request time.

Container (build context is the repo root, standalone output, non-root):

```bash
docker build -f apps/web/Dockerfile -t sentinela-web:dev .
docker run --rm -p 3000:3000 -e API_INTERNAL_URL=http://host.docker.internal:4000 sentinela-web:dev
```

## Later

Landing page with the 3D exploded view, sign-in, tenant-scoped dashboard, equipment detail,
alarm toast and charts (see `docs/brand.md` and the roadmap in the root README).

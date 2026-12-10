# apps/web

Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS 4, shadcn/ui. The dashboard and the
public site live in this one app (route groups): the public landing page, the status page, the
account screens and the dashboard.

## What exists

- **Public website** (F7), route group `(site)`, pt-BR at `/` and English at `/en`:
  - Sections: hero with the device, problem, how it works (each step says what was tested in
    simulation and what is still in development), who it is for, loss calculator, FAQ, waitlist,
    contact, footer (AGPL source link, privacy, status). The page says plainly that nothing is for
    sale and the hardware is not built. Sticky header with anchors (a menu below `lg`), theme
    toggle, language switcher and a sign-in link; header and gutters respect the safe-area insets.
    All copy is in `messages/*.json` (`Landing`, `Forms`, `Privacy`, `SiteMeta`), identical keys.
  - **3D hero** (`components/site/hero-story.tsx`, `device-canvas.tsx`): React Three Fiber and drei
    show `public/models/sentinela-device.v1.glb` in an exploded view driven by scroll (enclosure, board,
    two probes, door sensor, accelerometer, microphone; one text block per part, parts move along
    their axes with a damped spring, `src/lib/exploded.ts`). The model is a concept render made of
    simple named meshes, labelled as such in the caption. Regenerate it with
    `node tools/build-device-glb.mjs` (three.js from this app's dependencies; the output is
    committed, about 200 KB). The scene loads through `next/dynamic` (`ssr: false`) only after the
    first paint and when the browser is idle, lights come from lightformers built in code (no
    environment file, no CDN, no Draco or Meshopt), and the render loop stops while the hero is off
    screen. The stage has a fixed size, so nothing shifts when the model arrives.
  - **Static fallback**: an inline SVG drawing of the exploded device (`device-drawing.tsx`) is shown
    when `prefers-reduced-motion` is set, WebGL is missing, `navigator.connection.saveData` is on,
    `deviceMemory <= 2` or `hardwareConcurrency <= 2` (`src/lib/device-capabilities.ts`, pure and
    tested), when the model fails to load or the GL context is lost, and while the model loads. In
    that mode the parts are a plain list and the page does not pin. `data-mode`
    (`auto | static | 3d`) and `data-ready` on `[data-testid=hero-story]` expose the state.
  - **Loss calculator** (`src/lib/loss-calculator.ts` + `components/site/calculator.tsx`): inputs are
    equipments, stock value per equipment (R$), hours until noticed without alerts (default 10),
    minutes with alerts (default 15), product type and failures per year (default 2). Each product
    type has an illustrative spoilage curve (share of the stock lost by hours above the limit),
    documented in the file and on the page as a model, not a guarantee. Assumption: each failure
    hits one equipment. Outputs: loss per failure without and with alerts, yearly risk, and the
    difference, rolled with FluidUI's Stat Counter and formatted in BRL for the active locale.
    Everything runs in the browser.
  - **Waitlist and contact forms**: validated on the client with the shared schemas
    (`src/lib/lead-forms.ts`), a consent checkbox with the privacy link (text version
    `CONSENT_VERSION`), a hidden `website` honeypot (visually hidden, `aria-hidden`, `tabIndex -1`,
    `autocomplete="off"`), submitted to `POST /api/public/waitlist` and `/api/public/contact` through
    the same-origin proxy. States: sending (button disabled, no double submit), success, 429 ("try
    again in a few minutes"), 422 (the fields the API names are marked) and a network error.
  - **Privacy** at `/privacidade` and `/en/privacy`: what is stored, why, how long, how to ask for
    deletion, legal basis. The two slugs are separate routes; the other language's slug is a 404.
  - **SEO**: per-locale `generateMetadata` (canonical, `hreflang` pt-BR, en and x-default, Open
    Graph, Twitter), `public/og.png` (generated once by `node tools/build-site-assets.mjs`),
    `app/sitemap.ts` and `app/robots.ts` (origin from `WEB_URL` at request time), JSON-LD
    Organization and Product (no offer: nothing is for sale) in the landing page, `noindex` on the
    login, invitation, acknowledgement, dashboard and status pages.
- **Status page** (`/status` in Portuguese, `/en/status` in English; it was the home page before
  the landing existed): product name, tagline, theme toggle,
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
- **Accounts UI** (F3a), pt-BR at the root and English under `/en`, English path segments:
  `/login`, `/invite?token=`, `/dashboard` (site list, "New site" with `site:create`),
  `/dashboard/sites/[id]` (employees, admins, add-employee with `employee:manage`) and
  `/dashboard/platform` (tenant list, suspend/reactivate, PLATFORM only). The dashboard layout
  loads `/api/me` on the server and redirects to `/login` on 401. Actions are shown from the
  `permissions` returned by `/api/me`; the API stays the authority. A suspended tenant sees a
  notice instead of data; 403 on a site renders a forbidden panel, 404 the not-found page.
- **Devices and alarms on the site page** (F3b): a "Dispositivos" panel (name, device id, online
  dot with "seen N min ago" via `Intl.RelativeTimeFormat`, probe 1 temperature, door/power, open
  alarm badge) fed by `devices` in `GET /api/sites/:id` (missing list reads as empty), an "Alarmes
  abertos" panel from `GET /api/alarms?state=open&siteId=` (code label per `AlarmCode`, probe
  channel, opened-at in the site's time zone, value and limit in °C or minutes), and a claim form
  (`device:claim`, `POST /api/devices/claim`; one generic message for 404 so nothing leaks). The
  page re-fetches its server data every 15 s while the tab is visible (`AutoRefresh`, no animation).
  Dashboard site cards show device and open-alarm counts from one `GET /api/devices`; if it fails
  the cards render without them. Test ids: `device-list`, `device-row-<id>`, `device-temp-<id>`,
  `device-open-alarms-<id>`, `alarm-list`, `alarm-row-<id>`, `claim-form`, `claim-device-id`,
  `claim-code`, `claim-name`, `claim-submit`, `claim-error`.
- **Live alarms and acknowledgement** (F4, built against the spec and mocks until the API lands):
  `AlarmStreamProvider` opens one `EventSource('/api/alarms/stream')` for the whole dashboard (in
  the dashboard layout, for users with `alarm:read`; the connection state shows once as
  `live-status`; the card open-alarm counts follow the stream). Each event is validated with `AlarmStreamEventSchema` and merged by pure functions in
  `src/lib/alarm-stream.ts` (opened inserts at the top, closed leaves the open panel,
  acknowledged shows the ack). A new alarm shows a toast that drops in from the top with a FluidUI
  spring (appears without motion under `prefers-reduced-motion`), auto-dismisses after 8 s and is
  announced through an `aria-live="assertive"` region. The browser reconnects by itself; if it
  gives up we ask `/api/me` why: 401 shows the signed-out state with a link to sign in, 403 stops,
  anything else reopens with backoff, and a "reconnecting" hint shows after 10 s. `event: end`
  (the server's 10-minute cap) reconnects immediately, and every open after the first refreshes the
  server-rendered lists and counts. Toasts announce a new alarm of every site in the user's scope
  on every dashboard page (intended: an alarm must not wait for the right page); the per-site live
  count deltas restart on each route change. With `alarm:ack`
  each open alarm has a "Confirmar" button with an optional note (`POST /api/alarms/:id/ack`), and
  acknowledged rows read "Confirmado por <name> às <time> (painel | e-mail)". The public
  `/ack?token=` page (no session) reads `GET /api/ack/:token`, shows the alarm and acknowledges
  only on an explicit click (`POST /api/ack/:token`, never on load); invalid, expired and used
  links show one message, and a throttled visit (429) shows "too many attempts" instead. Test ids: `live-status` (`data-state` connected | reconnecting | signed-out), `live-signin`,
  `alarm-toast` (an `IslandToast`, see below), `alarm-ack-button-<id>`, `alarm-ack-note-<id>`, `alarm-ack-confirm-<id>`,
  `alarm-ack-info-<id>`, `ack-page`, `ack-confirm`, `ack-done`, `ack-error`, `ack-already`.
- **Dashboard** (F5 part 1; it reads `GET /api/overview` and `GET /api/devices/:id/series`, whose
  shapes are `OverviewSchema` and `DeviceSeriesSchema` in `@sentinela/schemas`). Verified here
  with unit tests and against a mock API (axe clean in both themes); the Playwright suite
  `e2e/tests/dashboard.spec.ts` runs against the real stack.
  - **Navigation**: Unidades, Alarmes (badge `nav-alarms-count` with the live open count, re-read
    after stream events) and Plataforma (`tenant:read`).
  - **`/dashboard`** (`overview`): sites as instrument panels (`overview-site-<id>`, `data-risk`)
    in risk order with their equipment (`overview-device-<id>`, `data-risk`): state chip (alarm,
    fault, disconnected, near limit, normal; text plus semantic colour), the probe-1 reading in the
    Doto dot-matrix face on a `StatCounter`, door and power, open alarms and a 6 h sparkline. Stream
    events reorder it at once (`applyAlarmEvent`) and a debounced re-fetch corrects it; it also
    re-fetches every 15 s. The site list with "New site" stays below. Empty states: the curious
    owl when there is no equipment yet (with the hint to claim a device), the calm owl "no open
    alarms" only when nothing is open.
  - **`/dashboard/devices/[id]`** (`device-page`): name, device id, site link, online and last
    seen, the reading rolling to new values (`device-reading`, `data-value`), probes, door and
    power, pill tabs 6 h / 24 h / 7 d (`range-tab-*`, `aria-selected`) driving the `AreaMorph`
    chart (`series-chart`, `data-range`, `data-points`) with limit lines, alarm bands and min/avg/max,
    and the device's alarm history with acknowledgement info (open and closed alarms filtered by
    device). 404 is the not-found page with the surprised owl, 403 the forbidden panel.
  - **`/dashboard/alarms`** (`alarms-page`): tabs Ativos / Histórico (`alarms-tab-active|history`),
    filters by site and type (`alarms-filter-site`, `alarms-filter-code`), inline acknowledgement
    (the same `AlarmRow` as the site page), live from the stream.
  - **Owl** (`src/components/owl.tsx`, `<Owl mood size followPointer title />`): the approved
    prototype (`design/owl-prototype.html`) as server-safe SVG: stroke `((1.6 + size * 0.012) * 27)
    / size` in viewBox units (`-1 -4 28 27`), folded wings only from 40 px, no chest mark, glyphs
    `?` `!` `z`, curious tilt of -8 degrees with a raised brow and a glance toward the `?`. A small
    client wrapper adds the blink (every 3 to 6 s) and the pointer follow (at most 0.9 px); both
    are off under `prefers-reduced-motion`. Rendered output was compared pixel for pixel with the
    prototype at 24, 32, 48, 96 and 220 px. Used only in empty states and the 404 page, never next
    to an open alarm.
  - **Motion pieces** (`src/components/motion/`, only `@usefluid/motion`): `StatCounter` (spring
    roll, tabular figures, instant under reduced motion), `AreaMorph` (`MorphPath` area and line,
    nulls break the line, geometry in `src/lib/chart.ts`, the SVG is named by a text summary) and
    `IslandToast` (the alarm toast as an island that drops in and widens).
  - Test ids: `overview`, `overview-site-<id>`, `overview-device-<id>`, `overview-reading-<id>`,
    `device-page`, `device-reading`, `probe-list`, `range-tab-6h|24h|7d`, `series-chart`,
    `device-alarms`, `alarms-page`, `alarms-tab-active|history`, `alarms-filter-site|code`,
    `alarms-list`, `owl` (`data-mood`, `data-size`), `nav-alarms-count`.
- **Limits panel** (F5 part 2, `components/config-panel.tsx`, logic in `src/lib/device-config.ts`)
  on the device page: a read-only summary for users without `threshold:configure`, a form for
  those with it (per probe: high, optional low with an enable box, hysteresis, raise and clear
  delays; door and power-loss delays when the device has a door sensor / always). Client
  validation runs `validateDeviceConfig` from `@sentinela/schemas`, the same code as the API, with
  one message per field. Save sends `PUT /api/devices/:id/config`; a state chip shows Aplicado
  (state-ok), Pendente (state-warning, "aguardando o dispositivo", polls the config every 5 s),
  Rejeitado with the version (state-alarm) or Padrão (never configured). Test ids: `config-panel`,
  `config-state` (`data-state`, `data-version`), `config-form`, `config-high-<probe>`,
  `config-low-<probe>`, `config-low-enabled-<probe>`, `config-hyst-<probe>`,
  `config-raise-<probe>`, `config-clear-<probe>`, `config-door`, `config-power`, `config-save`,
  `config-error`, `config-summary` (`<probe>` is the 0-based probe index).
- **Report panel** (F6, `components/report-panel.tsx`, logic in `src/lib/report.ts`) on the site
  page for users with `report:read`: presets 7 dias / 30 dias / Mês passado / Personalizado (date
  inputs, at most 31 days, validated before the download: required, order, too long) and a
  "Baixar PDF" button. It fetches `/api/reports/temperature.pdf?siteId=&from=&to=&locale=<UI locale>`
  through the proxy (binary body, `Content-Type` and `Content-Disposition` forwarded untouched,
  unit-tested), shows a spinner while the API builds it and saves the result from a Blob URL
  (revoked right after). A 4xx answer is shown in `report-error`: the API message for 422 (period
  too large) and 429 (try again), localized texts for 403, 404 and anything else. "Today" is the site's date, computed on the
  server. Test ids: `report-panel`, `report-preset-7d|30d|last-month|custom`, `report-from`,
  `report-to`, `report-download`, `report-error`.
- **`/api/*` proxy** (`src/app/api/[...path]/route.ts`, logic in `src/lib/api-proxy.ts`): forwards
  every method to `API_INTERNAL_URL/api/*` with query, body, cookie and content type, sends
  `Origin` as `WEB_URL` (so Better Auth sees the public origin) and returns status, body and all
  `Set-Cookie` headers unchanged. The browser only talks to its own origin; the session cookie is
  first-party. Response bodies are passed through as streams (never buffered), so Server-Sent
  Events arrive as they are sent (`no-store, no-transform`, `x-accel-buffering: no`), and the
  client's abort is forwarded to the upstream fetch so a closed tab frees the API connection.
  `/api/status` keeps its own, more specific route.
- **Server data access** in `src/lib/api.ts` (forwards the visitor's cookie and address, derived
  like the proxy does so the API's per-address throttle sees the visitor, not the web server; validates with the zod
  schemas of `@sentinela/schemas`, 401 to login, 404 to not-found, 403 to a result the page renders)
  and `src/lib/client-api.ts` for mutations.
- **`src/proxy.ts`** keeps `next-intl` and redirects `/dashboard` paths without a Better Auth
  session cookie to the locale's `/login` early; the real check is server-side in the layout.
- **AI diagnosis (F9)**: every alarm row (device history, alarms page, site panel) has an
  expandable "Diagnóstico automático" section (`DiagnosisPanel`). It fetches `GET /api/alarms/:id`
  when first opened and shows urgency chip (critical/high = alarm token, medium = warning, low =
  muted), cause category, likely cause, recommended action, confidence with a meter, evidence and
  the "confirm with a refrigeration technician" disclaimer. A missing diagnosis reads "generating"
  only for alarms opened less than 5 minutes ago; failed, refused or over-budget diagnoses read
  "unavailable". No owl next to an alarm.
- **Weekly reports**: `/dashboard/sites/[id]/reports` (list, calm owl empty state) and
  `/dashboard/reports/[id]` (summary, highlights, risks, actions, per-equipment lines, model and
  date); linked from the site page for users with `report:read`.
- **Ask box** on the device page (`device:read`): 5 to 500 characters, `POST /api/devices/:id/questions`,
  then `GET /api/questions/:id` every 2 s for up to 60 s with the curious owl while pending. 429
  shows the hourly question limit, a budget error the monthly AI limit.
- Logic in `src/lib/diagnosis.ts`; strings under `Ai` in both message files. Tested with mocked
  payloads (`test/diagnosis.test.ts`); no real AI calls.

### Billing (F10, web side)

Built against the API contract in `packages/schemas/src/billing.ts`; tested with mocked payloads
only (no payment provider, no real AI calls). Not exercised end to end until the API side lands.

- **Pricing section** on the landing (`#pricing`): tier table from `GET /api/public/pricing`,
  "illustrative prices, still being validated" while `illustrative` is true, link to the configurator.
- **Configurator** at `/precos` and `/en/pricing` (public): sites and equipment (cold room, freezer,
  display fridge, reach-in fridge), live quote from `POST /api/public/quote` (400 ms debounce, stale
  answers dropped), suggested devices per site and in total, monthly price in BRL, tier-by-tier
  explanation. CTA: waitlist when logged out, checkout when the signed-in user has `billing:manage`.
- **Billing page** `/dashboard/billing` (`billing:manage`, owners): status chip, quantity (a decrease
  applies next cycle and is refused below the claimed devices), allocations per site (sum within the
  pool, never below claimed), invoices with per-site breakdown and payment link, cancel with an
  inline confirmation, and the checkout form (CPF/CNPJ check digits validated, digits only sent)
  when the status is NONE or CANCELED. After checkout the first open invoice's payment page opens
  as an external link.
- **Help panel** (owners): question to `POST /api/billing/help`, polled every 2 s for up to 60 s with
  the curious owl, answer plus confidence; "talk to a person" sends `POST /api/billing/support`.
- **Overdue banner** for every tenant user from `GET /api/billing/notice`: "Payment overdue. Alarms
  keep working." with a link for owners. Never blocks a page.
- Logic in `src/lib/billing.ts`; strings under `Pricing` and `Billing`, plus `Nav.billing`, in both
  message files. Tests in `test/billing.test.ts`.

## Run

From the repository root:

```bash
pnpm install
pnpm --filter @sentinela/schemas build
pnpm --filter @sentinela/web dev          # http://localhost:3000 (PORT overrides)
pnpm --filter @sentinela/web test
pnpm --filter @sentinela/web typecheck
```

Environment, read at request time: `API_INTERNAL_URL` (default `http://localhost:4000`) and
`WEB_URL` (public origin of this app, sent to the API as `Origin`; falls back to the request host;
also the origin in canonical URLs, the sitemap, robots.txt and JSON-LD, default
`http://localhost:3000`).

Container (build context is the repo root, standalone output, non-root):

```bash
docker build -f apps/web/Dockerfile -t sentinela-web:dev .
docker run --rm -p 3000:3000 -e API_INTERNAL_URL=http://host.docker.internal:4000 sentinela-web:dev
```

## Later

The light 3D equipment model on the device page (see `docs/brand.md` and the roadmap in the root
README).

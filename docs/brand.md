# Visual identity

> Direction agreed before any UI exists. The design system (tokens, components) implements it in
> `apps/web`; this file is the reference for decisions.

## Direction: a precision instrument, cold and calm

Sentinela is a measuring instrument that watches refrigeration day and night. The interface should
feel precise and trustworthy, never like a generic SaaS template.

- **Colour carries meaning, not decoration.** Graphite and frost white as the base, one cold accent
  (ice cyan) for the healthy state, amber for attention, red for alarm. No purple gradients, no
  glassmorphism, no decorative glow.
- **Typography:** a clean sans-serif for text; a monospace for data, labels and units; a dot-matrix
  face only for the large live reading (for example `4.2 °C`), like the display of a cold room
  controller. All fonts open-licensed.
- **Shapes:** square or slightly rounded corners on data panels, thin 1px rules forming a spec-sheet
  grid in the hardware sections.
- **Motion with meaning:** spring motion (FluidUI) only where it informs: a reading rolling to its
  new value, an alarm dropping in from the top, a state morphing from normal to alarm, a chart
  flowing between ranges. Every animation respects `prefers-reduced-motion`.
- **3D with a job:** on the landing page, one object: the Sentinela device in a scroll-driven
  exploded view (enclosure, board, probes, accelerometer, microphone). In the dashboard, only a
  light model of the equipment coloured by state, on the equipment detail page. Nothing heavy on
  phones; a static fallback when WebGL or bandwidth is limited.

## Light and dark themes

- The landing page and the dashboard both have a visible light/dark toggle.
- First visit follows the device preference (`prefers-color-scheme`); with no preference, light.
- The choice is remembered per browser and applied before the first paint (no flash of the wrong
  theme).
- Every colour is a semantic token (`--background`, `--foreground`, `--accent`, `--state-ok`,
  `--state-warning`, `--state-alarm`...) defined for both themes; shadcn/ui and FluidUI's
  `--fluid-*` variables are mapped onto the same tokens so both libraries follow the theme.
- Contrast meets WCAG AA in both themes, including state colours on their backgrounds.

## Mascot: the watch owl

An owl that keeps watch at night, when refrigeration tends to fail and nobody is around.

- Single-outline style, consistent with FluidUI's mascots (eyes as cut-outs, blinks, follows the
  pointer, moods: calm, curious, surprised, sleepy).
- Used with restraint: empty states, onboarding, the face of the help/AI assistant, the 404 page.
  Never inside data panels or next to an active alarm.
- Must read well at 24 px, in both themes, and in one colour.
- **Approved (prototype 4, `apps/web/design/owl-prototype.html`):** one outline drawn in
  `currentColor`, stroke about 1.9 px at 24 px that grows gently with size; eyes as rings with
  pupils; moods calm, curious (head tilted, one brow raised, a small "?"), surprised ("!") and
  sleepy (closed eyes, "z"); folded wings only from 40 px, starting and ending on the body
  outline. The snowflake fallback was not needed.

## Building blocks

| Need | Choice |
|---|---|
| Components | shadcn/ui (Radix, Tailwind CSS) |
| Motion pieces | FluidUI (`@usefluid/motion`, MIT): Stat Counter, Area Morph, Spring Bars, Progress Ring, Rank List, Pill Tabs, Spring Switch, Island Toast, Mascot |
| Theme switching | `next-themes` (system default, persisted, no flash) |
| 3D | three.js through React Three Fiber, glTF models, lazy-loaded |

## References

| Reference | Taken from it |
|---|---|
| [FluidUI](https://fluidui.willradoux.com) | spring-driven readings, charts, alarm toast, mascot style |
| [Teenage Engineering](https://teenage.engineering) | instrument-panel language: monospace labels, square corners, spec-sheet grid |
| [Nothing design language](https://www.shadcn.io/design/nothing) | dot-matrix type for the large reading only |
| [iyO exploded view](https://www.awwwards.com/inspiration/interactive-webgl-exploded-view-iyo) | scroll-driven exploded view of the device |
| [Ion X1 by Lusion](https://www.awwwards.com/inspiration/conceptual-product-landing-page) | light and material quality of the 3D object |
| [Quantum Wallet by 14islands](https://www.awwwards.com/inspiration/hardware-product-quantum-wallet) | storytelling rhythm for a physical product |
| [Disruptive Technologies, cold storage](https://www.disruptive-technologies.com/cold-storage-solution) | compliance report as a headline benefit |
| [Augury](https://www.augury.com) | equipment ordered by risk |
| [Samsara operations overview](https://www.samsara.com/ca/blog/introducing-the-operations-overview-dashboard) | multi-site overview as the owner's home screen |
| [ThingsBoard 3D model viewer](https://thingsboard.io/iot-hub/widgets/3d-model-viewer/) | equipment model coloured by live state |

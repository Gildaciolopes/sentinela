#!/usr/bin/env node
/**
 * Renders the static Open Graph / Twitter image of the public site once:
 * apps/web/public/og.png (1200x630). The page is plain HTML with the project's own fonts and an
 * exploded drawing of the device (concept, like the landing page). Commit the PNG.
 *
 * Usage:  node tools/build-site-assets.mjs     (needs Playwright's Chromium: pnpm exec playwright install chromium)
 */
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const e2eRequire = createRequire(path.join(root, 'e2e/package.json'));
const playwright = await import(pathToFileURL(e2eRequire.resolve('@playwright/test')).href);
const chromium = (playwright.default ?? playwright).chromium;

const font = (pkg, file) =>
  pathToFileURL(path.join(root, 'apps/web/node_modules/@fontsource', pkg, 'files', file)).href;

const html = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><style>
@font-face{font-family:'Plex';font-weight:600;src:url('${font('ibm-plex-sans', 'ibm-plex-sans-latin-600-normal.woff2')}')}
@font-face{font-family:'Plex';font-weight:400;src:url('${font('ibm-plex-sans', 'ibm-plex-sans-latin-400-normal.woff2')}')}
@font-face{font-family:'PlexMono';src:url('${font('ibm-plex-mono', 'ibm-plex-mono-latin-500-normal.woff2')}')}
*{box-sizing:border-box;margin:0}
body{width:1200px;height:630px;background:#f6f9fb;color:#24282d;font-family:'Plex',sans-serif;position:relative;overflow:hidden}
.grid{position:absolute;inset:0;background-image:linear-gradient(to right,#dde3e8 1px,transparent 1px),linear-gradient(to bottom,#dde3e8 1px,transparent 1px);background-size:56px 56px}
.left{position:absolute;left:72px;top:64px;width:600px}
.brand{font-family:'PlexMono';font-size:22px;letter-spacing:.24em;text-transform:uppercase}
h1{margin-top:44px;font-size:62px;line-height:1.08;font-weight:600;letter-spacing:-.02em}
.sub{margin-top:28px;font-size:26px;line-height:1.4;color:#4e5a63}
.tag{position:absolute;left:72px;bottom:56px;font-family:'PlexMono';font-size:20px;letter-spacing:.06em;color:#4e5a63;display:flex;align-items:center;gap:12px}
.dot{width:12px;height:12px;border-radius:50%;background:#a86a0b}
svg{position:absolute;right:40px;top:90px;width:470px;height:430px;color:#24282d}
</style></head><body>
<div class="grid"></div>
<div class="left"><p class="brand">Sentinela</p>
<h1>Saiba que a câmara fria falhou antes de perder o estoque.</h1>
<p class="sub">Alerta por e-mail para câmaras frias e freezers.</p></div>
<p class="tag"><span class="dot"></span>Em desenvolvimento · imagem conceitual</p>
<svg viewBox="30 40 560 420" fill="none" stroke="currentColor" stroke-width="2">
<g stroke-opacity=".4" stroke-dasharray="3 5" stroke-width="1.2"><path d="M320 112V176M320 200V282M180 312H112M460 312H508M320 354V388"/></g>
<rect x="170" y="62" width="300" height="42" rx="9" fill="#fff"/><circle cx="440" cy="83" r="5" fill="#0e6b86" stroke="none"/><path d="M232 83H292" stroke-linecap="round"/>
<rect x="190" y="178" width="260" height="14" rx="2" fill="#eef2f5"/><rect x="206" y="160" width="86" height="18" rx="2" fill="#fff"/><rect x="306" y="166" width="34" height="12" fill="currentColor"/><rect x="350" y="170" width="24" height="8" fill="currentColor"/><rect x="428" y="170" width="16" height="8" fill="#0e6b86" stroke="none"/>
<path d="M180 300C150 300 130 306 100 318S70 340 62 356M180 322C150 322 130 330 106 346S90 372 86 392"/>
<rect x="52" y="352" width="12" height="34" rx="5" fill="#fff" transform="rotate(-14 58 369)"/><rect x="78" y="388" width="12" height="34" rx="5" fill="#fff" transform="rotate(-6 84 405)"/>
<path d="M180 290H460a10 10 0 0 1 10 10V344a10 10 0 0 1-10 10H180a10 10 0 0 1-10-10V300a10 10 0 0 1 10-10Z" fill="#eef2f5"/>
<rect x="510" y="290" width="62" height="64" rx="7" fill="#fff"/><rect x="510" y="312" width="62" height="12" fill="currentColor" stroke="none"/>
<rect x="236" y="410" width="100" height="10" rx="2" fill="#eef2f5"/><rect x="270" y="400" width="26" height="10" fill="currentColor" stroke="none"/>
<rect x="392" y="398" width="76" height="36" rx="6" fill="#fff"/><rect x="462" y="404" width="10" height="24" rx="3" fill="currentColor" stroke="none"/>
</svg></body></html>`;

const out = path.join(root, 'apps/web/public/og.png');
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  // A file: page, so the file: font URLs are allowed to load.
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'sentinela-og-')), 'og.html');
  writeFileSync(file, html);
  await page.goto(pathToFileURL(file).href, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: out, type: 'png' });
} finally {
  await browser.close();
}
console.log(`wrote ${path.relative(root, out)} (${(statSync(out).size / 1024).toFixed(1)} KB)`);

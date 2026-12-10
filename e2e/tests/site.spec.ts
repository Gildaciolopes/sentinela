import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { CONSENT_VERSION } from '@sentinela/schemas';
import { expect, request, test, type APIRequestContext, type Page } from '@playwright/test';
import { env } from '../support/env';

/**
 * Public website (F7): landing in both languages and themes, the 3D hero and its static fallback,
 * the loss calculator, the waitlist and contact forms against the real stack (stored, e-mails in
 * Mailpit), honeypot, SEO endpoints.
 */
const messages = (locale: string) =>
  JSON.parse(
    readFileSync(new URL(`../../apps/web/messages/${locale}.json`, import.meta.url), 'utf8'),
  ) as {
    Landing: {
      hero: { title: string };
      device: { caption: string };
      waitlist: { successTitle: string };
      contact: { successTitle: string };
      calculator: { increase: string; equipments: string };
    };
  };
const ptBR = messages('pt-BR');
const en = messages('en');

/** Waits for the hero to settle: either the 3D model painted or the static drawing is final. */
async function heroSettled(page: Page): Promise<'3d' | 'static'> {
  const hero = page.getByTestId('hero-story');
  await expect(hero).toHaveAttribute('data-mode', /^(static|3d)$/, { timeout: 15_000 });
  const mode = (await hero.getAttribute('data-mode')) as '3d' | 'static';
  if (mode === '3d') {
    // The canvas loads after first paint; if WebGL fails the page falls back on its own.
    await expect
      .poll(
        async () =>
          (await hero.getAttribute('data-ready')) === 'true' ||
          (await hero.getAttribute('data-mode')) === 'static',
        {
          timeout: 30_000,
        },
      )
      .toBe(true);
  }
  return (await hero.getAttribute('data-mode')) as '3d' | 'static';
}

const locales = [
  { path: '/', lang: 'pt-BR', copy: ptBR },
  { path: '/en', lang: 'en', copy: en },
] as const;

for (const { path, lang, copy } of locales) {
  for (const scheme of ['light', 'dark'] as const) {
    test(`landing ${lang} renders with no WCAG 2 A/AA violations in the ${scheme} theme`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(path);
      await expect(page.locator('html')).toHaveAttribute('lang', lang);
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${scheme}\\b`));
      await expect(
        page.getByRole('heading', { level: 1, name: copy.Landing.hero.title }),
      ).toBeVisible();
      await expect(page.getByTestId('device-caption')).toHaveText(copy.Landing.device.caption);
      await heroSettled(page);

      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze();
      expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
    });
  }
}

test('landing has the header anchors, the login link and no horizontal overflow at 360 px', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/');
  await heroSettled(page);
  await expect(page.getByTestId('theme-toggle')).toBeVisible();
  await expect(page.getByTestId('locale-switcher')).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  // Below `lg` the anchors fold into the menu; the sign-in link is in it.
  await page.getByRole('button', { name: /menu/i }).click();
  await expect(page.getByTestId('site-nav').getByRole('link', { name: 'Entrar' })).toBeVisible();
  await page.getByTestId('site-nav').getByRole('link', { name: 'Calculadora' }).click();
  await expect(page).toHaveURL(/#calculator$/);
});

test('with reduced motion the static drawing is shown and there is no canvas', async ({
  browser,
}) => {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByTestId('hero-story')).toHaveAttribute('data-mode', 'static', {
    timeout: 15_000,
  });
  await expect(page.getByTestId('device-fallback')).toBeVisible();
  await expect(page.getByTestId('device-caption')).toBeVisible();
  await page.waitForTimeout(1_000);
  await expect(page.locator('canvas')).toHaveCount(0);
  // The parts are all listed, no scroll story.
  await expect(page.getByTestId('device-parts').getByRole('listitem')).toHaveCount(6);
  await context.close();
});

test('the 3D hero follows the scroll when WebGL is available', async ({ page }) => {
  await page.goto('/');
  const mode = await heroSettled(page);
  test.skip(mode !== '3d', 'no WebGL on this runner: the static fallback is covered above');

  await expect(page.locator('canvas')).toHaveCount(1);
  // The stage keeps a fixed size: nothing shifts when the model arrives.
  const box = await page.getByTestId('device-stage').boundingBox();
  expect(box!.height).toBeGreaterThan(200);

  await page.getByTestId('part-board').scrollIntoViewIfNeeded();
  await page
    .getByTestId('part-board')
    .evaluate((el) =>
      window.scrollTo(
        0,
        el.getBoundingClientRect().top + window.scrollY - window.innerHeight * 0.4,
      ),
    );
  await expect(page.getByTestId('part-board')).toHaveAttribute('data-active', 'true');
  await expect(page.getByTestId('device-label')).toContainText('02 / 06');
});

test('the calculator updates its results when the inputs change', async ({ page }) => {
  await page.goto('/');
  const withoutAlert = page.getByTestId('calc-loss-without');
  const difference = page.getByTestId('calc-difference');

  // Defaults: R$ 5,000 per equipment, dairy and meat, 10 h without alerts -> all of it is lost.
  await expect(withoutAlert).toHaveAttribute('data-value', '5000');
  await expect(difference).toHaveAttribute('data-value', '9875');

  await page.getByTestId('calc-hoursWithout').fill('2');
  await expect(withoutAlert).toHaveAttribute('data-value', '1000'); // 20% of the stock
  await expect(page.getByTestId('calc-year-without')).toHaveAttribute('data-value', '2000');

  await page.getByTestId('calc-sensitivity').selectOption('frozen');
  await expect(withoutAlert).toHaveAttribute('data-value', '4000'); // 80% after 2 h

  // Waiting as long without an alert as with one leaves nothing to gain.
  await page.getByTestId('calc-minutesWith').fill('120');
  await expect(difference).toHaveAttribute('data-value', '0');

  // Steppers have accessible names and move the value.
  const equipments = page.getByTestId('calc-equipments');
  await expect(equipments).toHaveValue('3');
  await page
    .getByRole('button', {
      name: ptBR.Landing.calculator.increase.replace('{field}', ptBR.Landing.calculator.equipments),
    })
    .click();
  await expect(equipments).toHaveValue('4');

  // Results are written in reais.
  await expect(page.getByTestId('calc-loss-without')).toContainText(/R\$\s?4\.000/);
});

test('the calculator formats reais for English visitors', async ({ page }) => {
  await page.goto('/en');
  await expect(page.getByTestId('calc-loss-without')).toContainText('R$5,000');
});

test('the privacy page exists in both languages and links back', async ({ page }) => {
  await page.goto('/privacidade');
  await expect(page.getByRole('heading', { level: 1, name: 'Privacidade' })).toBeVisible();
  await page.goto('/en/privacy');
  await expect(page.getByRole('heading', { level: 1, name: 'Privacy' })).toBeVisible();
  // The other language's slug is not a page.
  expect((await page.request.get('/privacy')).status()).toBe(404);
  expect((await page.request.get('/en/privacidade')).status()).toBe(404);

  // The footer of the landing points at the right slug per language.
  await page.goto('/');
  await expect(page.getByTestId('footer-privacy')).toHaveAttribute('href', '/privacidade');
  await page.goto('/en');
  await expect(page.getByTestId('footer-privacy')).toHaveAttribute('href', '/en/privacy');
});

test.describe('SEO', () => {
  test('sitemap.xml lists both languages of the landing and of the privacy page', async ({
    request: api,
  }) => {
    const res = await api.get('/sitemap.xml');
    expect(res.status()).toBe(200);
    const xml = await res.text();
    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]!).pathname);
    expect(locs).toEqual(expect.arrayContaining(['/', '/en', '/privacidade', '/en/privacy']));
    expect(xml).not.toMatch(/dashboard|login/);
  });

  test('robots.txt disallows the app and points at the sitemap', async ({ request: api }) => {
    const res = await api.get('/robots.txt');
    expect(res.status()).toBe(200);
    const txt = await res.text();
    expect(txt).toMatch(/Disallow: \/dashboard/);
    expect(txt).toMatch(/Disallow: \/en\/dashboard/);
    expect(txt).toMatch(/Sitemap: .+\/sitemap\.xml/);
  });

  test('the landing declares hreflang alternates, Open Graph and JSON-LD', async ({ page }) => {
    await page.goto('/');
    const hrefs = async (lang: string) =>
      page
        .locator(`link[rel="alternate"][hreflang="${lang}"]`)
        .evaluateAll((els) => els.map((e) => new URL((e as HTMLLinkElement).href).pathname));
    expect(await hrefs('pt-BR')).toContain('/');
    expect(await hrefs('en')).toContain('/en');
    expect(await hrefs('x-default')).toContain('/');
    expect(
      new URL((await page.locator('link[rel="canonical"]').getAttribute('href'))!).pathname,
    ).toBe('/');
    await expect(page.locator('meta[property="og:image"]')).toHaveAttribute(
      'content',
      /\/og\.png$/,
    );
    await expect(page.locator('meta[name="twitter:card"]')).toHaveAttribute(
      'content',
      'summary_large_image',
    );

    const ld = JSON.parse(await page.locator('script[type="application/ld+json"]').innerText()) as {
      '@graph': { '@type': string }[];
    };
    expect(ld['@graph'].map((n) => n['@type'])).toEqual(['Organization', 'Product']);

    const og = await page.request.get('/og.png');
    expect(og.status()).toBe(200);
    expect(og.headers()['content-type']).toContain('image/png');
  });

  test('the English landing points its canonical at /en', async ({ page }) => {
    await page.goto('/en');
    expect(
      new URL((await page.locator('link[rel="canonical"]').getAttribute('href'))!).pathname,
    ).toBe('/en');
  });

  test('login and the dashboard are noindex; the status panel moved to /status', async ({
    page,
  }) => {
    await page.goto('/login');
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
    await page.goto('/status');
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
    await expect(page.getByTestId('status-overall')).toBeVisible();
  });
});

// ---- Forms against the real stack ---------------------------------------------------------

interface MailSummary {
  ID: string;
  Subject: string;
  To: { Address: string }[];
}

let mailpit: APIRequestContext;
let anon: APIRequestContext;

test.beforeAll(async () => {
  mailpit = await request.newContext();
  anon = await request.newContext({
    baseURL: env.webUrl,
    extraHTTPHeaders: { origin: env.webUrl },
  });
});
test.afterAll(async () => {
  await mailpit.dispose();
  await anon.dispose();
});

async function mails(query: string): Promise<MailSummary[]> {
  const res = await mailpit.get(`${env.mailpitUrl}/api/v1/search`, {
    params: { query, limit: 100 },
  });
  return ((await res.json()) as { messages: MailSummary[] }).messages;
}

const fresh = () => randomUUID().slice(0, 8);

test.describe('waitlist and contact forms', () => {
  test.describe.configure({ mode: 'serial' });

  test('a visitor joins the waitlist; the team and the visitor get e-mails', async ({ page }) => {
    const token = fresh();
    const email = `lead-${token}@visitor.example`;
    await page.goto('/#waitlist');
    await heroSettled(page);

    // Client validation first: nothing is sent while the form is incomplete.
    await page.getByTestId('waitlist-submit').click();
    await expect(page.getByTestId('waitlist-error')).toBeVisible();
    await expect(page.getByTestId('waitlist-name')).toHaveAttribute('aria-invalid', 'true');

    await page.getByTestId('waitlist-name').fill(`E2E Lead ${token}`);
    await page.getByTestId('waitlist-email').fill(email);
    await page.getByTestId('waitlist-business').selectOption('bakery');
    await page.getByTestId('waitlist-units').fill('3');
    await page.getByTestId('waitlist-city').fill('Curitiba');
    await page.getByTestId('waitlist-form').getByTestId('consent').check();
    await page.getByTestId('waitlist-submit').click();

    await expect(page.getByTestId('waitlist-success')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(ptBR.Landing.waitlist.successTitle)).toBeVisible();

    // Notification to the team (mentions the visitor) and confirmation to the visitor.
    await expect
      .poll(async () => (await mails(`to:${email}`)).length, {
        timeout: 30_000,
        intervals: [1_000],
      })
      .toBeGreaterThanOrEqual(1);
    await expect
      .poll(
        async () =>
          (await mails(token)).filter((m) => !m.To.some((t) => t.Address === email)).length,
        { timeout: 30_000, intervals: [1_000] },
      )
      .toBeGreaterThanOrEqual(1);

    // The same address again: still a success, and the page does not reveal it was known.
    await page.goto('/#waitlist');
    await page.getByTestId('waitlist-name').fill(`E2E Lead ${token}`);
    await page.getByTestId('waitlist-email').fill(email.toUpperCase());
    await page.getByTestId('waitlist-business').selectOption('bakery');
    await page.getByTestId('waitlist-units').fill('3');
    await page.getByTestId('waitlist-form').getByTestId('consent').check();
    await page.getByTestId('waitlist-submit').click();
    await expect(page.getByTestId('waitlist-success')).toBeVisible({ timeout: 15_000 });
  });

  test('English visitors see the English confirmation', async ({ page }) => {
    const token = fresh();
    await page.goto('/en#waitlist');
    await page.getByTestId('waitlist-name').fill(`E2E Lead ${token}`);
    await page.getByTestId('waitlist-email').fill(`lead-${token}@visitor.example`);
    await page.getByTestId('waitlist-business').selectOption('restaurant');
    await page.getByTestId('waitlist-units').fill('2');
    await page.getByTestId('waitlist-form').getByTestId('consent').check();
    await page.getByTestId('waitlist-submit').click();
    await expect(page.getByText(en.Landing.waitlist.successTitle)).toBeVisible({ timeout: 15_000 });
  });

  test('a visitor sends a contact message; the team gets an e-mail', async ({ page }) => {
    const token = fresh();
    const email = `contact-${token}@visitor.example`;
    await page.goto('/#contact');
    await page.getByTestId('contact-name').fill(`E2E Contact ${token}`);
    await page.getByTestId('contact-email').fill(email);
    await page.getByTestId('contact-message').fill(`Quero conversar sobre o piloto ${token}.`);
    await page.getByTestId('contact-form').getByTestId('consent').check();
    await page.getByTestId('contact-submit').click();

    await expect(page.getByTestId('contact-success')).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(async () => (await mails(token)).length, { timeout: 30_000, intervals: [1_000] })
      .toBeGreaterThanOrEqual(1);
  });

  test('a form without consent is not sent', async ({ page }) => {
    let sent = 0;
    await page.route('**/api/public/**', (route) => {
      sent += 1;
      return route.continue();
    });
    await page.goto('/#contact');
    await page.getByTestId('contact-name').fill('Sem Consentimento');
    await page.getByTestId('contact-email').fill('no-consent@visitor.example');
    await page.getByTestId('contact-message').fill('Mensagem longa o bastante para valer.');
    await page.getByTestId('contact-submit').click();
    await expect(page.getByTestId('contact-error')).toBeVisible();
    await expect(page.getByTestId('contact-form').getByTestId('consent')).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    expect(sent).toBe(0);
  });

  test('the honeypot field is hidden from people and assistive technology', async ({ page }) => {
    await page.goto('/');
    const trap = page.getByTestId('honeypot').first();
    await expect(trap).toHaveAttribute('aria-hidden', 'true');
    const input = trap.locator('input');
    await expect(input).toHaveAttribute('tabindex', '-1');
    await expect(input).toHaveAttribute('autocomplete', 'off');
    await expect(input).toHaveAttribute('name', 'website');
    await expect(input).not.toBeInViewport();
  });

  test('a request that fills the honeypot is answered ok but sends no e-mail', async () => {
    const token = fresh();
    const res = await anon.post('/api/public/waitlist', {
      data: {
        name: `Bot ${token}`,
        email: `bot-${token}@spam.example`,
        businessType: 'other',
        units: 1,
        locale: 'pt-BR',
        consent: true,
        consentVersion: CONSENT_VERSION,
        website: 'http://spam.example',
      },
    });
    expect(res.status()).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    // Give the mailer time to prove it stays silent.
    await new Promise((r) => setTimeout(r, 4_000));
    expect(await mails(token)).toHaveLength(0);
  });

  test('a 429 from the API shows the "try later" message and keeps the form', async ({ page }) => {
    await page.route('**/api/public/contact', (route) =>
      route.fulfill({ status: 429, json: { code: 'RATE_LIMITED' } }),
    );
    await page.goto('/#contact');
    await page.getByTestId('contact-name').fill('Muitas Tentativas');
    await page.getByTestId('contact-email').fill('limit@visitor.example');
    await page.getByTestId('contact-message').fill('Mensagem longa o bastante para valer.');
    await page.getByTestId('contact-form').getByTestId('consent').check();
    await page.getByTestId('contact-submit').click();
    await expect(page.getByTestId('contact-error')).toContainText(/Muitas tentativas/);
    await expect(page.getByTestId('contact-name')).toHaveValue('Muitas Tentativas');
    await expect(page.getByTestId('contact-submit')).toBeEnabled();
  });

  test('a 422 marks the fields the API names', async ({ page }) => {
    await page.route('**/api/public/waitlist', (route) =>
      route.fulfill({ status: 422, json: { code: 'VALIDATION', issues: [{ path: ['email'] }] } }),
    );
    await page.goto('/#waitlist');
    await page.getByTestId('waitlist-name').fill('Ana Souza');
    await page.getByTestId('waitlist-email').fill('ana@visitor.example');
    await page.getByTestId('waitlist-business').selectOption('market');
    await page.getByTestId('waitlist-units').fill('1');
    await page.getByTestId('waitlist-form').getByTestId('consent').check();
    await page.getByTestId('waitlist-submit').click();
    await expect(page.getByTestId('waitlist-email')).toHaveAttribute('aria-invalid', 'true');
  });

  test('no double submit: a slow API receives one request', async ({ page }) => {
    let calls = 0;
    await page.route('**/api/public/contact', async (route) => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 800));
      await route.fulfill({ status: 200, json: { ok: true } });
    });
    await page.goto('/#contact');
    await page.getByTestId('contact-name').fill('Clique Duplo');
    await page.getByTestId('contact-email').fill('double@visitor.example');
    await page.getByTestId('contact-message').fill('Mensagem longa o bastante para valer.');
    await page.getByTestId('contact-form').getByTestId('consent').check();
    await page.getByTestId('contact-submit').dblclick();
    await expect(page.getByTestId('contact-success')).toBeVisible({ timeout: 10_000 });
    expect(calls).toBe(1);
  });
});

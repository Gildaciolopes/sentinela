import { describe, expect, it } from 'vitest';

import sitemap from '../src/app/sitemap';
import robots from '../src/app/robots';
import {
  DISALLOWED_PATHS,
  alternatesFor,
  jsonLd,
  robotsRules,
  siteOrigin,
  sitePath,
  sitemapEntries,
} from '../src/lib/site-seo';

describe('siteOrigin', () => {
  it('uses WEB_URL, stripped to its origin, with a localhost default', () => {
    expect(siteOrigin({ WEB_URL: 'https://sentinela.example/some/path' } as never)).toBe(
      'https://sentinela.example',
    );
    expect(siteOrigin({} as never)).toBe('http://localhost:3000');
    expect(siteOrigin({ WEB_URL: 'not a url' } as never)).toBe('http://localhost:3000');
  });
});

describe('paths and alternates', () => {
  it('maps pages to per-locale paths', () => {
    expect(sitePath('home', 'pt-BR')).toBe('/');
    expect(sitePath('home', 'en')).toBe('/en');
    expect(sitePath('privacy', 'pt-BR')).toBe('/privacidade');
    expect(sitePath('privacy', 'en')).toBe('/en/privacy');
  });

  it('declares both languages and x-default (pt-BR) with a self canonical', () => {
    expect(alternatesFor('home', 'en')).toEqual({
      canonical: '/en',
      languages: { 'pt-BR': '/', en: '/en', 'x-default': '/' },
    });
  });
});

describe('sitemap', () => {
  const entries = sitemapEntries('https://sentinela.example', new Date('2026-12-10'));
  const urls = entries.map((e) => e.url);

  it('lists the landing page and the privacy page in both languages', () => {
    expect(urls).toEqual([
      'https://sentinela.example/',
      'https://sentinela.example/en',
      'https://sentinela.example/privacidade',
      'https://sentinela.example/en/privacy',
    ]);
  });

  it('links the language versions of each entry', () => {
    expect(entries[0]!.alternates?.languages).toEqual({
      'pt-BR': 'https://sentinela.example/',
      en: 'https://sentinela.example/en',
    });
  });

  it('never lists the app, the API or the status page', () => {
    for (const u of urls) expect(u).not.toMatch(/dashboard|login|api|status|invite|ack/);
  });

  it('is served by the route handler from WEB_URL', () => {
    process.env.WEB_URL = 'https://sentinela.example';
    expect(sitemap().map((e) => e.url)).toContain('https://sentinela.example/en');
  });
});

describe('robots', () => {
  it('allows the public site and disallows the app in both languages', () => {
    const r = robotsRules('https://sentinela.example');
    const rule = Array.isArray(r.rules) ? r.rules[0]! : r.rules;
    expect(rule.allow).toBe('/');
    for (const p of ['/dashboard', '/en/dashboard', '/login', '/en/login', '/api/', '/status']) {
      expect(rule.disallow).toContain(p);
    }
    expect(rule.disallow).toEqual([...DISALLOWED_PATHS]);
    expect(r.sitemap).toBe('https://sentinela.example/sitemap.xml');
  });

  it('is served by the route handler', () => {
    expect(robots().sitemap).toMatch(/\/sitemap\.xml$/);
  });
});

describe('jsonLd', () => {
  const ld = jsonLd('https://sentinela.example', 'pt-BR', {
    description: 'd',
    productName: 'Sentinela',
    productDescription: 'pd',
    status: 'Em desenvolvimento',
  });

  it('describes an Organization and a Product', () => {
    const types = ld['@graph'].map((n) => n['@type']);
    expect(types).toEqual(['Organization', 'Product']);
  });

  it('does not offer the product for sale and states its status', () => {
    const product = ld['@graph'][1]!;
    expect(product).not.toHaveProperty('offers');
    expect(JSON.stringify(product)).toContain('Em desenvolvimento');
  });
});

import type { Page } from '@playwright/test';

declare global {
  interface Window {
    __themeLog: { t: number; cls: string }[];
  }
}

/**
 * Records every change of the <html> class with its time, starting before any page script runs,
 * so a test can compare the moment the theme class was set with the first paint.
 */
export async function recordThemeChanges(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__themeLog = [];
    const record = () => {
      const html = document.documentElement;
      if (html) window.__themeLog.push({ t: performance.now(), cls: html.className });
    };
    new MutationObserver(record).observe(document, {
      attributes: true,
      attributeFilter: ['class'],
      subtree: true,
    });
  });
}

export interface ThemeTimeline {
  firstPaint: number;
  log: { t: number; cls: string }[];
}

export async function themeTimeline(page: Page): Promise<ThemeTimeline> {
  await page.waitForFunction(() => performance.getEntriesByName('first-paint').length > 0);
  return page.evaluate(() => ({
    firstPaint: performance.getEntriesByName('first-paint')[0]!.startTime,
    log: window.__themeLog,
  }));
}

export const hasTheme = (cls: string, theme: 'light' | 'dark') => cls.split(/\s+/).includes(theme);

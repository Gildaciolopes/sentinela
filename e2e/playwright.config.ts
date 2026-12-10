import { defineConfig, devices } from '@playwright/test';
import { env } from './support/env';

export default defineConfig({
  testDir: './tests',
  globalSetup: './global-setup.ts',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: env.webUrl,
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'stack', testMatch: /stack\.spec\.ts/ },
    {
      name: 'browser',
      testMatch: /(theme|i18n|a11y|status)\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
      dependencies: ['stack'],
    },
    {
      // Public website: landing in both languages and themes, 3D hero and fallback, calculator,
      // waitlist and contact against the real stack (Mailpit), SEO endpoints.
      name: 'site',
      testMatch: /site\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
      dependencies: ['stack'],
    },
    { name: 'simulator', testMatch: /simulator\.spec\.ts/, dependencies: ['stack'] },
    {
      // Needs `make seed`. Isolation through the real stack, API and UI.
      name: 'accounts',
      testMatch: /(isolation-api|isolation-ui|invitation)\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
      dependencies: ['stack'],
    },
    {
      // Needs `make seed` and the sim image. Devices, readings, alarms through the worker.
      name: 'ingestion',
      testMatch: /ingestion\.spec\.ts/,
      dependencies: ['accounts', 'simulator'],
    },
    {
      // E-mails in Mailpit, acknowledgement links, live dashboard.
      name: 'alerts',
      testMatch: /alerts\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
      dependencies: ['ingestion'],
    },
    {
      // Owner home by risk, device page, alarms page, owl, axe. Makes its own devices and frames.
      name: 'dashboard',
      testMatch: /dashboard\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
      dependencies: ['accounts'],
    },
    {
      // PUT the limits as the owner, the simulator applies them and alarms with the new one.
      // Needs `make seed` and the sim image.
      name: 'remote-config',
      testMatch: /remote-config\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
      dependencies: ['accounts'],
    },
    {
      // Temperature report PDF: makes its own device and frames; download as API and as UI.
      name: 'report',
      testMatch: /report\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
      dependencies: ['accounts'],
    },
    {
      // AI diagnosis and questions with the worker in AI_MODE=fixture (no API calls). Makes its own device.
      name: 'ai',
      testMatch: /ai\.spec\.ts/,
      dependencies: ['ingestion'],
    },
    {
      // Quote, checkout, webhooks, pool and invoices with the FAKE payment provider (never Asaas),
      // on a tenant it creates. The worker applies the events. Needs `make seed` and AI_MODE=fixture.
      name: 'billing',
      testMatch: /billing\.spec\.ts/,
      dependencies: ['accounts'],
    },
    {
      // Stops a dependency on purpose, so it runs after everything else.
      name: 'degraded',
      testMatch: /degraded\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
      dependencies: [
        'browser',
        'site',
        'simulator',
        'accounts',
        'ingestion',
        'alerts',
        'dashboard',
        'remote-config',
        'report',
        'ai',
        'billing',
      ],
    },
  ],
});

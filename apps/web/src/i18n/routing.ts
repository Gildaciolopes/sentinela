import { defineRouting } from 'next-intl/routing';

export const routing = defineRouting({
  locales: ['pt-BR', 'en'],
  defaultLocale: 'pt-BR',
  localePrefix: 'as-needed',
  // pt-BR first: `/` is always Portuguese; English lives at `/en` and is chosen explicitly.
  localeDetection: false,
});

export type Locale = (typeof routing.locales)[number];

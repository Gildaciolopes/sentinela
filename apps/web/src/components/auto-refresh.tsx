'use client';

import { useEffect } from 'react';

import { useRouter } from '@/i18n/navigation';

/** Re-renders the page's server data every `seconds` while the tab is visible. Renders nothing. */
export function AutoRefresh({ seconds = 15 }: { seconds?: number }) {
  const router = useRouter();
  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') router.refresh();
    }, seconds * 1000);
    return () => window.clearInterval(id);
  }, [router, seconds]);
  return null;
}

import { SiteListSchema, SubscriptionViewSchema } from '@sentinela/schemas';
import { setRequestLocale } from 'next-intl/server';

import { BillingView } from '@/components/billing-view';
import { ForbiddenPanel, LoadError, TenantInactiveNotice } from '@/components/notices';
import { getMe, serverGet } from '@/lib/api';

export const dynamic = 'force-dynamic';

export default async function BillingPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ quantity?: string }>;
}) {
  const { locale } = await params;
  const { quantity } = await searchParams;
  setRequestLocale(locale);
  const me = await getMe(locale);
  if (!me) return <LoadError />;
  if (!me.permissions.includes('billing:manage')) return <ForbiddenPanel />;

  const [subscription, sites] = await Promise.all([
    serverGet('/billing', SubscriptionViewSchema, locale),
    serverGet('/sites', SiteListSchema, locale),
  ]);
  if (!subscription.ok) {
    if (subscription.kind === 'inactive') return <TenantInactiveNotice />;
    if (subscription.kind === 'forbidden') return <ForbiddenPanel />;
    return <LoadError />;
  }
  const asked = Number(quantity);
  return (
    <BillingView
      initial={subscription.data}
      sites={sites.ok ? sites.data.sites.map((s) => ({ id: s.id, name: s.name })) : []}
      initialQuantity={Number.isInteger(asked) && asked > 0 ? asked : null}
      defaultEmail={me.user.email}
      defaultName={me.user.name}
    />
  );
}

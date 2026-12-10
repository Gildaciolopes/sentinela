import { getTranslations, setRequestLocale } from 'next-intl/server';

import { LoginForm } from '@/components/login-form';
import { Panel } from '@/components/panel';
import { redirect } from '@/i18n/navigation';
import { peekMe } from '@/lib/api';

export const dynamic = 'force-dynamic';

export default async function LoginPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  if (await peekMe()) redirect({ href: '/dashboard', locale });
  const t = await getTranslations('Auth');

  return (
    <Panel title={t('loginTitle')} titleId="login-title">
      <div className="grid gap-5 px-5 py-6">
        <p className="text-sm text-muted-foreground">{t('loginLead')}</p>
        <LoginForm />
      </div>
    </Panel>
  );
}

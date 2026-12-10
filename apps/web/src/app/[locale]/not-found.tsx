import { getTranslations } from 'next-intl/server';

import { Owl } from '@/components/owl';
import { buttonVariants } from '@/components/ui/button';
import { Link } from '@/i18n/navigation';
import { cn } from '@/lib/utils';

export default async function NotFound() {
  const t = await getTranslations('NotFound');
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-5xl flex-col justify-center px-5 sm:px-8">
      <section
        data-testid="not-found-page"
        className="max-w-lg border border-border bg-card px-5 py-6 text-card-foreground"
        style={{ borderRadius: 'var(--radius)' }}
      >
        <div className="flex items-center gap-4">
          <span className="text-foreground">
            <Owl mood="surprised" size={64} />
          </span>
          <p className="font-mono text-3xl tracking-[0.08em]">404</p>
        </div>
        <h1 className="mt-2 text-2xl font-semibold">{t('title')}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{t('body')}</p>
        <Link href="/dashboard" className={cn(buttonVariants({ variant: 'outline' }), 'mt-5')}>
          {t('back')}
        </Link>
      </section>
    </main>
  );
}

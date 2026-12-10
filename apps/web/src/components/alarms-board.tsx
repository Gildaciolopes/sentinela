'use client';

import { STORED_ALARM_CODES, type AlarmWithAck } from '@sentinela/schemas';
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { useAlarmEvents } from '@/components/alarm-stream';
import { AlarmRow } from '@/components/alarm-row';
import { OwlNotice } from '@/components/owl-notice';
import { Panel } from '@/components/panel';
import { ALL, applyEventToTabs, filterAlarms, sortAlarms, upsertAlarm } from '@/lib/alarms-view';
import { cn } from '@/lib/utils';

type Tab = 'active' | 'history';
export type BoardSite = { id: string; name: string; timezone: string };

const SELECT =
  'h-8 rounded-md border border-border bg-background px-2 text-sm text-foreground focus-visible:outline-2';

/** Active and history tabs with site and type filters; acknowledgement inline, live from the stream. */
export function AlarmsBoard({
  open: initialOpen,
  closed: initialClosed,
  sites,
  canAck,
}: {
  /** `null` when the list could not be loaded. */
  open: AlarmWithAck[] | null;
  closed: AlarmWithAck[] | null;
  sites: BoardSite[];
  canAck: boolean;
}) {
  const t = useTranslations('AlarmsPage');
  const ta = useTranslations('Alarms');
  const [tab, setTab] = useState<Tab>('active');
  const [siteId, setSiteId] = useState(ALL);
  const [code, setCode] = useState(ALL);
  const [lists, setLists] = useState({ open: initialOpen, closed: initialClosed });
  const [seen, setSeen] = useState({ initialOpen, initialClosed });
  if (seen.initialOpen !== initialOpen || seen.initialClosed !== initialClosed) {
    setSeen({ initialOpen, initialClosed });
    setLists({ open: initialOpen, closed: initialClosed });
  }

  useAlarmEvents((event) => {
    setLists((l) =>
      l.open === null || l.closed === null
        ? l
        : applyEventToTabs({ open: l.open, closed: l.closed }, event),
    );
  });

  const replace = (alarm: AlarmWithAck) =>
    setLists((l) => ({
      open: l.open && l.open.some((a) => a.id === alarm.id) ? upsertAlarm(l.open, alarm) : l.open,
      closed:
        l.closed && l.closed.some((a) => a.id === alarm.id)
          ? upsertAlarm(l.closed, alarm)
          : l.closed,
    }));

  const siteById = new Map(sites.map((s) => [s.id, s]));
  const current = tab === 'active' ? lists.open : lists.closed;
  const shown = current ? sortAlarms(filterAlarms(current, { siteId, code })) : null;
  const filtered = siteId !== ALL || code !== ALL;

  return (
    <div data-testid="alarms-page" className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="tablist" aria-label={t('tabs')} className="flex gap-1">
          {(['active', 'history'] as const).map((k) => (
            <button
              key={k}
              type="button"
              role="tab"
              id={`alarms-tab-${k}`}
              data-testid={`alarms-tab-${k}`}
              aria-selected={tab === k}
              aria-controls="alarms-panel"
              tabIndex={tab === k ? 0 : -1}
              onClick={() => setTab(k)}
              onKeyDown={(e) => {
                if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
                e.preventDefault();
                const next = k === 'active' ? 'history' : 'active';
                setTab(next);
                document.getElementById(`alarms-tab-${next}`)?.focus();
              }}
              className={cn(
                'rounded-full border px-4 py-1 font-mono text-xs',
                tab === k
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border text-muted-foreground hover:text-foreground',
              )}
            >
              {t(k === 'active' ? 'tabActive' : 'tabHistory')}
              {k === 'active' && lists.open ? (
                <span data-testid="alarms-active-count" className="ml-2 tabular-nums">
                  {lists.open.length}
                </span>
              ) : null}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
            {t('filterSite')}
            <select
              data-testid="alarms-filter-site"
              value={siteId}
              onChange={(e) => setSiteId(e.target.value)}
              className={SELECT}
            >
              <option value={ALL}>{t('allSites')}</option>
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
            {t('filterCode')}
            <select
              data-testid="alarms-filter-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              className={SELECT}
            >
              <option value={ALL}>{t('allCodes')}</option>
              {STORED_ALARM_CODES.map((c) => (
                <option key={c} value={c}>
                  {ta(`code.${c}`)}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      <div id="alarms-panel" role="tabpanel" aria-labelledby={`alarms-tab-${tab}`}>
        {shown === null ? (
          <p role="alert" data-testid="alarms-list" className="text-sm text-state-alarm">
            {t('loadError')}
          </p>
        ) : shown.length === 0 ? (
          // The owl never sits next to an open alarm: plain text when any is open.
          filtered || (lists.open?.length ?? 0) > 0 ? (
            <p data-testid="alarms-empty" className="text-sm text-muted-foreground">
              {filtered ? t('noMatch') : t('emptyHistoryTitle')}
            </p>
          ) : (
            <OwlNotice
              mood="calm"
              testId="alarms-empty"
              title={t(tab === 'active' ? 'emptyActiveTitle' : 'emptyHistoryTitle')}
              body={t(tab === 'active' ? 'emptyActiveBody' : 'emptyHistoryBody')}
            />
          )
        ) : (
          <Panel
            title={t(tab === 'active' ? 'tabActive' : 'tabHistory')}
            titleId="alarms-list-title"
          >
            <ul
              data-testid="alarms-list"
              data-count={shown.length}
              className="divide-y divide-border"
            >
              {shown.map((a) => (
                <AlarmRow
                  key={a.id}
                  alarm={a}
                  timeZone={siteById.get(a.siteId)?.timezone ?? 'UTC'}
                  siteName={siteById.get(a.siteId)?.name}
                  canAck={canAck}
                  onAcked={replace}
                />
              ))}
            </ul>
          </Panel>
        )}
      </div>
    </div>
  );
}

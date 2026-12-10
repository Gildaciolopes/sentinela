'use client';

import {
  DeviceConfigViewSchema,
  type DeviceConfigState,
  type DeviceConfigView,
} from '@sentinela/schemas';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useEffect, useRef, useState, type FormEvent } from 'react';

import { FormError, FormField } from '@/components/form-field';
import { Panel } from '@/components/panel';
import { Button } from '@/components/ui/button';
import { clientFetch } from '@/lib/client-api';
import { formatDateTime } from '@/lib/devices';
import {
  buildConfig,
  firstErrorKey,
  probeWarnings,
  toForm,
  type ConfigForm,
  type FieldError,
  type ProbeForm,
} from '@/lib/device-config';
import { cn } from '@/lib/utils';

const POLL_MS = 5_000;

const CHIP: Record<DeviceConfigState, string> = {
  applied: 'border-state-ok bg-state-ok-surface text-state-ok',
  pending: 'border-state-warning bg-state-warning-surface text-state-warning',
  rejected: 'border-state-alarm bg-state-alarm-surface text-state-alarm',
  none: 'border-border text-muted-foreground',
};

/** The "Limites" panel of the device page: summary for everyone, a form for `threshold:configure`. */
export function ConfigPanel({
  deviceId,
  initial,
  canEdit,
  timeZone,
  latestTempsC = [],
}: {
  deviceId: string;
  initial: DeviceConfigView | null;
  canEdit: boolean;
  timeZone: string;
  /** Latest reading per probe slot, for the "limit hardly ever fires" hint. */
  latestTempsC?: readonly (number | null)[];
}) {
  const t = useTranslations('Config');
  const [view, setView] = useState(initial);
  const [form, setForm] = useState<ConfigForm | null>(initial ? toForm(initial.desired) : null);
  // The version the form was loaded with: sent as expectedVersion so a save over someone else's
  // newer one is refused (the polled `view` may already be newer than the form).
  const [loadedVersion, setLoadedVersion] = useState(initial?.desired.version ?? 0);
  const [errors, setErrors] = useState<Record<string, FieldError>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [loadFailed, setLoadFailed] = useState(initial === null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const pending = view?.state === 'pending';

  // The first load can fail (the server render could not reach the API): try once from here.
  useEffect(() => {
    if (initial !== null) return;
    let live = true;
    void clientFetch(`/devices/${deviceId}/config`).then((result) => {
      if (!live) return;
      const parsed = result.ok ? DeviceConfigViewSchema.safeParse(result.data) : null;
      if (parsed?.success) {
        setView(parsed.data);
        setForm(toForm(parsed.data.desired));
        setLoadedVersion(parsed.data.desired.version);
        setLoadFailed(false);
      }
    });
    return () => {
      live = false;
    };
  }, [deviceId, initial]);

  // While the device has not answered, watch for the answer.
  useEffect(() => {
    if (!pending) return;
    const id = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void clientFetch(`/devices/${deviceId}/config`).then((result) => {
        const parsed = result.ok ? DeviceConfigViewSchema.safeParse(result.data) : null;
        if (parsed?.success) setView(parsed.data);
      });
    }, POLL_MS);
    return () => window.clearInterval(id);
  }, [deviceId, pending]);

  if (!view || !form) {
    return (
      <Panel title={t('title')} titleId="config-title" testId="config-panel">
        <p role={loadFailed ? 'alert' : undefined} className="px-5 py-4 text-sm text-state-alarm">
          {t('loadError')}
        </p>
      </Panel>
    );
  }

  function setProbe(index: number, patch: Partial<ProbeForm>) {
    setForm((f) =>
      f ? { ...f, probes: f.probes.map((p, i) => (i === index ? { ...p, ...patch } : p)) } : f,
    );
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!view || !form) return;
    setFormError(null);
    const built = buildConfig(form, view.desired);
    setErrors(built.errors);
    if (!built.config) {
      const key = firstErrorKey(form, built.errors);
      if (key) document.querySelector<HTMLInputElement>(`[data-testid="config-${key}"]`)?.focus();
      return;
    }
    setSaving(true);
    const result = await clientFetch(`/devices/${deviceId}/config`, {
      method: 'PUT',
      body: { ...built.config, expectedVersion: loadedVersion },
    });
    setSaving(false);
    const parsed = result.ok ? DeviceConfigViewSchema.safeParse(result.data) : null;
    if (parsed?.success) {
      setView(parsed.data);
      setForm(toForm(parsed.data.desired));
      setLoadedVersion(parsed.data.desired.version);
      return;
    }
    setFormError(
      t(
        !result.ok && result.status === 422
          ? 'saveInvalid'
          : !result.ok && result.status === 403
            ? 'saveForbidden'
            : !result.ok && result.status === 409
              ? 'saveConflict'
              : 'saveError',
      ),
    );
    queueMicrotask(() => errorRef.current?.focus());
  }

  return (
    <Panel
      title={t('title')}
      titleId="config-title"
      testId="config-panel"
      aside={<StateChip view={view} />}
    >
      {view.state === 'pending' ? (
        <p data-testid="config-pending" className="px-5 pt-4 text-sm text-muted-foreground">
          {t('pendingHint')}
        </p>
      ) : null}
      {view.state === 'rejected' ? (
        <p role="alert" className="px-5 pt-4 text-sm text-state-alarm">
          {t('rejectedHint', { version: view.lastResult?.version ?? view.desired.version })}
        </p>
      ) : null}
      {view.state === 'none' ? (
        <p className="px-5 pt-4 text-sm text-muted-foreground">{t('noneHint')}</p>
      ) : null}

      {canEdit ? (
        <form
          data-testid="config-form"
          onSubmit={onSubmit}
          noValidate
          aria-label={t('title')}
          className="grid gap-6 px-5 py-5"
        >
          {form.probes.map((p, i) => (
            <fieldset key={i} className="grid gap-3 border-0 p-0">
              <legend className="mb-2 font-mono text-xs tracking-[0.14em] uppercase">
                {t('probe', { n: i + 1 })}
              </legend>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <NumberField
                  field={`high-${i}`}
                  label={t('high')}
                  unit="°C"
                  value={p.high}
                  error={errors[`high-${i}`]}
                  onChange={(v) => setProbe(i, { high: v })}
                />
                <div className="grid gap-1.5">
                  <NumberField
                    field={`low-${i}`}
                    label={t('low')}
                    unit="°C"
                    value={p.low}
                    disabled={!p.lowEnabled}
                    error={p.lowEnabled ? errors[`low-${i}`] : undefined}
                    onChange={(v) => setProbe(i, { low: v })}
                  />
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      data-testid={`config-low-enabled-${i}`}
                      checked={p.lowEnabled}
                      onChange={(e) =>
                        setProbe(i, {
                          lowEnabled: e.target.checked,
                          low: e.target.checked && p.low === '' ? '0' : p.low,
                        })
                      }
                    />
                    {t('lowEnabled')}
                  </label>
                </div>
                <NumberField
                  field={`hyst-${i}`}
                  label={t('hysteresis')}
                  unit="°C"
                  value={p.hyst}
                  error={errors[`hyst-${i}`]}
                  onChange={(v) => setProbe(i, { hyst: v })}
                />
                <NumberField
                  field={`raise-${i}`}
                  label={t('raiseDelay')}
                  unit="s"
                  value={p.raise}
                  error={errors[`raise-${i}`]}
                  onChange={(v) => setProbe(i, { raise: v })}
                />
                <NumberField
                  field={`clear-${i}`}
                  label={t('clearDelay')}
                  unit="s"
                  value={p.clear}
                  error={errors[`clear-${i}`]}
                  onChange={(v) => setProbe(i, { clear: v })}
                />
              </div>
              {probeWarnings(p, latestTempsC[i] ?? null).map((w) => (
                <p
                  key={w}
                  data-testid={`config-warning-${w}-${i}`}
                  className="text-xs text-state-warning"
                >
                  {t(`warning.${w}`)}
                </p>
              ))}
            </fieldset>
          ))}
          <fieldset className="grid gap-3 border-0 p-0">
            <legend className="mb-2 font-mono text-xs tracking-[0.14em] uppercase">
              {t('device')}
            </legend>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {view.hasDoor ? (
                <NumberField
                  field="door"
                  label={t('door')}
                  unit="s"
                  value={form.door}
                  error={errors['door']}
                  onChange={(v) => setForm((f) => (f ? { ...f, door: v } : f))}
                />
              ) : null}
              <NumberField
                field="power"
                label={t('power')}
                unit="s"
                value={form.power}
                error={errors['power']}
                onChange={(v) => setForm((f) => (f ? { ...f, power: v } : f))}
              />
            </div>
          </fieldset>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" data-testid="config-save" size="sm" disabled={saving}>
              {saving ? t('saving') : t('save')}
            </Button>
            <p className="text-xs text-muted-foreground">{t('saveHint')}</p>
          </div>
          <FormError message={formError} testId="config-error" ref={errorRef} />
        </form>
      ) : (
        <Summary view={view} timeZone={timeZone} />
      )}
    </Panel>
  );
}

function StateChip({ view }: { view: DeviceConfigView }) {
  const t = useTranslations('Config');
  const label =
    view.state === 'rejected'
      ? t('state.rejected', { version: view.lastResult?.version ?? view.desired.version })
      : t(`state.${view.state}`);
  return (
    <span
      data-testid="config-state"
      data-state={view.state}
      data-version={view.desired.version}
      className={cn(
        'rounded-full border px-2.5 py-0.5 font-mono text-xs whitespace-nowrap',
        CHIP[view.state],
      )}
    >
      {label}
    </span>
  );
}

function NumberField({
  field,
  label,
  unit,
  value,
  error,
  disabled,
  onChange,
}: {
  field: string;
  label: string;
  unit: string;
  value: string;
  error: FieldError | undefined;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const t = useTranslations('Config');
  const message = error
    ? error.code === 'range'
      ? t('error.range', { min: error.min ?? 0, max: error.max ?? 0 })
      : t(`error.${error.code}`)
    : null;
  return (
    <FormField
      id={`config-field-${field}`}
      testId={`config-${field}`}
      label={`${label} (${unit})`}
      inputMode="decimal"
      autoComplete="off"
      spellCheck={false}
      value={value}
      disabled={disabled}
      error={message}
      onChange={(e) => onChange(e.target.value)}
      className="font-mono tabular-nums"
    />
  );
}

/** Read-only view for people without `threshold:configure`. */
function Summary({ view, timeZone }: { view: DeviceConfigView; timeZone: string }) {
  const t = useTranslations('Config');
  const locale = useLocale();
  const f = useFormatter();
  const n = (v: number) => f.number(v, { maximumFractionDigits: 2 });
  const { desired } = view;
  return (
    <div data-testid="config-summary" className="grid gap-4 px-5 py-5">
      {desired.probes.map((p, i) => (
        <dl key={i} className="grid gap-x-6 gap-y-1 font-mono text-xs sm:grid-cols-[auto_1fr]">
          <dt className="tracking-[0.14em] uppercase">{t('probe', { n: i + 1 })}</dt>
          <dd className="text-muted-foreground">
            {t('summaryProbe', {
              high: n(p.highC),
              low: p.lowC === null ? t('lowOff') : `${n(p.lowC)} °C`,
              hysteresis: n(p.hysteresisC),
              raise: p.raiseDelayS,
              clear: p.clearDelayS,
            })}
          </dd>
        </dl>
      ))}
      <p className="font-mono text-xs text-muted-foreground">
        {view.hasDoor ? `${t('door')}: ${desired.doorMaxOpenS} s · ` : ''}
        {t('power')}: {desired.powerLossDelayS} s
      </p>
      {desired.updatedAt ? (
        <p className="font-mono text-xs text-muted-foreground">
          {t('updated', {
            when: formatDateTime(desired.updatedAt, timeZone, locale),
            by: desired.updatedBy ?? '-',
          })}
        </p>
      ) : null}
    </div>
  );
}

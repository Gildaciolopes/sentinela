/**
 * Waitlist and contact forms: client validation with the shared zod schemas, the mapping of
 * validation failures to message codes, and the submit through the same-origin proxy. Pure where
 * possible so it is unit-tested without a browser.
 */
import {
  CONSENT_VERSION,
  ContactRequestSchema,
  WaitlistRequestSchema,
  type ContactRequest,
  type WaitlistRequest,
} from '@sentinela/schemas';

/** Codes the forms translate under `Forms.errors.*`. */
export type FieldError =
  'required' | 'email' | 'tooShort' | 'tooLong' | 'range' | 'consent' | 'invalid';

export type FieldErrors<K extends string> = Partial<Record<K, FieldError>>;

export type WaitlistField = 'name' | 'email' | 'businessType' | 'units' | 'city' | 'consent';
export type ContactField = 'name' | 'email' | 'message' | 'consent';

export interface WaitlistValues {
  name: string;
  email: string;
  businessType: string;
  units: string;
  city: string;
  consent: boolean;
  fax_only: string;
}

export interface ContactValues {
  name: string;
  email: string;
  message: string;
  consent: boolean;
  fax_only: string;
}

export type Validation<T, K extends string> =
  { ok: true; data: T } | { ok: false; errors: FieldErrors<K> };

interface IssueLike {
  path: PropertyKey[];
  code: string;
}

function mapIssues<K extends string>(
  error: { issues: IssueLike[] },
  known: readonly K[],
): FieldErrors<K> {
  const errors: FieldErrors<K> = {};
  for (const issue of error.issues) {
    const field = issue.path[0];
    if (typeof field !== 'string' || !(known as readonly string[]).includes(field)) continue;
    if (errors[field as K]) continue;
    let code: FieldError = 'invalid';
    if (field === 'consent' || field === 'consentVersion') code = 'consent';
    else if (issue.code === 'too_small') {
      code = field === 'units' ? 'range' : 'tooShort';
    } else if (issue.code === 'too_big') {
      code = field === 'units' ? 'range' : 'tooLong';
    } else if (issue.code === 'invalid_format' && field === 'email') code = 'email';
    else if (issue.code === 'invalid_type') code = 'required';
    errors[(field === 'consentVersion' ? 'consent' : field) as K] = code;
  }
  return errors;
}

const blank = (v: string) => v.trim() === '';

const WAITLIST_FIELDS = ['name', 'email', 'businessType', 'units', 'city', 'consent'] as const;
const CONTACT_FIELDS = ['name', 'email', 'message', 'consent'] as const;

export function validateWaitlist(
  values: WaitlistValues,
  locale: 'pt-BR' | 'en',
): Validation<WaitlistRequest, WaitlistField> {
  const errors: FieldErrors<WaitlistField> = {};
  if (blank(values.name)) errors.name = 'required';
  if (blank(values.email)) errors.email = 'required';
  if (blank(values.businessType)) errors.businessType = 'required';
  if (blank(values.units)) errors.units = 'required';
  if (!values.consent) errors.consent = 'consent';

  const units = Number(values.units);
  const parsed = WaitlistRequestSchema.safeParse({
    name: values.name,
    email: values.email.trim(),
    businessType: values.businessType,
    units: Number.isFinite(units) ? units : undefined,
    city: blank(values.city) ? undefined : values.city,
    locale,
    consent: values.consent,
    consentVersion: CONSENT_VERSION,
    fax_only: values.fax_only === '' ? undefined : values.fax_only,
  });
  if (parsed.success && Object.keys(errors).length === 0) return { ok: true, data: parsed.data };
  const fromSchema = parsed.success ? {} : mapIssues(parsed.error, WAITLIST_FIELDS);
  return { ok: false, errors: { ...fromSchema, ...errors } };
}

export function validateContact(
  values: ContactValues,
  locale: 'pt-BR' | 'en',
): Validation<ContactRequest, ContactField> {
  const errors: FieldErrors<ContactField> = {};
  if (blank(values.name)) errors.name = 'required';
  if (blank(values.email)) errors.email = 'required';
  if (blank(values.message)) errors.message = 'required';
  if (!values.consent) errors.consent = 'consent';

  const parsed = ContactRequestSchema.safeParse({
    name: values.name,
    email: values.email.trim(),
    message: values.message,
    locale,
    consent: values.consent,
    consentVersion: CONSENT_VERSION,
    fax_only: values.fax_only === '' ? undefined : values.fax_only,
  });
  if (parsed.success && Object.keys(errors).length === 0) return { ok: true, data: parsed.data };
  const fromSchema = parsed.success ? {} : mapIssues(parsed.error, CONTACT_FIELDS);
  return { ok: false, errors: { ...fromSchema, ...errors } };
}

export type SubmitOutcome<K extends string> =
  | { kind: 'success' }
  | { kind: 'rateLimited' }
  | { kind: 'invalid'; errors: FieldErrors<K> }
  | { kind: 'error' };

/**
 * Field errors out of a 422 body: `{ issues: [{ path: 'email', message }] }`, the API's contract
 * (`ApiErrorSchema`). Paths are dotted (`city`, `items.0.name`), so the first segment is the field.
 * Anything unrecognised yields an empty object (the form then shows its general "check the
 * fields" error).
 */
export function fieldErrorsFromBody<K extends string>(
  body: unknown,
  known: readonly K[],
): FieldErrors<K> {
  const out: FieldErrors<K> = {};
  if (typeof body !== 'object' || body === null) return out;
  const issues = (body as { issues?: unknown }).issues;
  if (!Array.isArray(issues)) return out;
  for (const issue of issues) {
    const path = (issue as { path?: unknown } | null)?.path;
    if (typeof path !== 'string') continue;
    // `consentVersion` failing means the consent text changed under an open page.
    const head = path.split('.')[0] ?? '';
    const name = head === 'consentVersion' ? 'consent' : head;
    if (!(known as readonly string[]).includes(name) || out[name as K]) continue;
    out[name as K] = name === 'consent' ? 'consent' : name === 'email' ? 'email' : 'invalid';
  }
  return out;
}

export function outcomeFromStatus<K extends string>(
  status: number,
  body: unknown,
  known: readonly K[],
): SubmitOutcome<K> {
  if (status >= 200 && status < 300) return { kind: 'success' };
  if (status === 429) return { kind: 'rateLimited' };
  if (status === 422 || status === 400) {
    return { kind: 'invalid', errors: fieldErrorsFromBody(body, known) };
  }
  return { kind: 'error' };
}

/** POST a lead through the same-origin proxy. Never throws. */
export async function submitLead<K extends string>(
  kind: 'waitlist' | 'contact',
  payload: WaitlistRequest | ContactRequest,
  known: readonly K[],
): Promise<SubmitOutcome<K>> {
  try {
    const response = await fetch(`/api/public/${kind}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      credentials: 'same-origin',
      cache: 'no-store',
    });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return outcomeFromStatus(response.status, body, known);
  } catch {
    return { kind: 'error' };
  }
}

export type ConfirmOutcome = 'success' | 'invalid' | 'rateLimited' | 'error';

/** The API answers 404 for an unknown or expired token and 422 for a malformed one. */
export function confirmOutcomeFromStatus(status: number): ConfirmOutcome {
  if (status >= 200 && status < 300) return 'success';
  if (status === 404 || status === 422 || status === 400) return 'invalid';
  if (status === 429) return 'rateLimited';
  return 'error';
}

/**
 * Confirms a waitlist address. Only ever called from the confirmation page's button (a POST, never
 * on page load: mail scanners and prefetchers open links). Never throws.
 */
export async function confirmWaitlist(token: string): Promise<ConfirmOutcome> {
  try {
    const response = await fetch('/api/public/waitlist/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
      credentials: 'same-origin',
      cache: 'no-store',
    });
    return confirmOutcomeFromStatus(response.status);
  } catch {
    return 'error';
  }
}

export { CONTACT_FIELDS, WAITLIST_FIELDS };

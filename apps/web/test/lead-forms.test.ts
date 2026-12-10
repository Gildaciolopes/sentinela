import { CONSENT_VERSION, HONEYPOT_FIELD } from '@sentinela/schemas';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CONTACT_FIELDS,
  WAITLIST_FIELDS,
  confirmOutcomeFromStatus,
  fieldErrorsFromBody,
  outcomeFromStatus,
  submitLead,
  validateContact,
  validateWaitlist,
  type ContactValues,
  type WaitlistValues,
} from '../src/lib/lead-forms';

const waitlist: WaitlistValues = {
  name: 'Ana Souza',
  email: 'Ana@Padaria.example',
  businessType: 'bakery',
  units: '3',
  city: '',
  consent: true,
  fax_only: '',
};
const contact: ContactValues = {
  name: 'Ana Souza',
  email: 'ana@padaria.example',
  message: 'Quero entender como funciona.',
  consent: true,
  fax_only: '',
};

describe('validateWaitlist', () => {
  it('accepts a good form and builds the API payload', () => {
    const r = validateWaitlist(waitlist, 'pt-BR');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data).toMatchObject({
        name: 'Ana Souza',
        email: 'ana@padaria.example',
        businessType: 'bakery',
        units: 3,
        locale: 'pt-BR',
        consent: true,
        consentVersion: CONSENT_VERSION,
      });
      expect(r.data.city).toBeUndefined();
    }
  });

  it('marks empty required fields as required', () => {
    const r = validateWaitlist(
      { ...waitlist, name: '', email: '', businessType: '', units: '' },
      'en',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors).toMatchObject({
        name: 'required',
        email: 'required',
        businessType: 'required',
        units: 'required',
      });
    }
  });

  it('maps schema failures to message codes', () => {
    const r = validateWaitlist(
      { ...waitlist, name: 'A', email: 'not-an-email', units: '900', city: 'x'.repeat(200) },
      'pt-BR',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.name).toBe('tooShort');
      expect(r.errors.email).toBe('email');
      expect(r.errors.units).toBe('range');
      expect(r.errors.city).toBe('tooLong');
    }
  });

  it('rejects zero or fractional units and a missing consent', () => {
    const zero = validateWaitlist({ ...waitlist, units: '0' }, 'pt-BR');
    const half = validateWaitlist({ ...waitlist, units: '1.5' }, 'pt-BR');
    const noConsent = validateWaitlist({ ...waitlist, consent: false }, 'pt-BR');
    expect(zero.ok || zero.errors.units).toBe('range');
    expect(half.ok).toBe(false);
    expect(noConsent.ok || noConsent.errors.consent).toBe('consent');
  });

  it('does not submit a filled honeypot (the schema allows only an empty value)', () => {
    const r = validateWaitlist({ ...waitlist, fax_only: 'http://spam.example' }, 'en');
    expect(r.ok).toBe(false);
  });
});

describe('validateContact', () => {
  it('accepts a good form', () => {
    expect(validateContact(contact, 'en').ok).toBe(true);
  });

  it('flags a short message and a missing consent', () => {
    const r = validateContact({ ...contact, message: 'oi', consent: false }, 'pt-BR');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.message).toBe('tooShort');
      expect(r.errors.consent).toBe('consent');
    }
  });

  it('requires every field', () => {
    const r = validateContact({ ...contact, name: ' ', email: '', message: '' }, 'pt-BR');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(Object.keys(r.errors).sort()).toEqual(['email', 'message', 'name']);
  });
});

describe('response mapping', () => {
  it('maps 2xx to success, 429 to rate limited, 422/400 to invalid, the rest to error', () => {
    expect(outcomeFromStatus(200, { ok: true }, WAITLIST_FIELDS)).toEqual({ kind: 'success' });
    expect(outcomeFromStatus(201, null, WAITLIST_FIELDS)).toEqual({ kind: 'success' });
    expect(outcomeFromStatus(429, null, WAITLIST_FIELDS)).toEqual({ kind: 'rateLimited' });
    expect(outcomeFromStatus(422, { code: 'VALIDATION' }, WAITLIST_FIELDS)).toEqual({
      kind: 'invalid',
      errors: {},
    });
    expect(outcomeFromStatus(500, null, WAITLIST_FIELDS)).toEqual({ kind: 'error' });
    expect(outcomeFromStatus(404, null, WAITLIST_FIELDS)).toEqual({ kind: 'error' });
  });

  it('reads field errors from the API `issues` (dotted string paths), ignoring unknown fields', () => {
    expect(
      fieldErrorsFromBody(
        {
          issues: [
            { path: 'email', message: 'x' },
            { path: 'nope', message: 'y' },
          ],
        },
        CONTACT_FIELDS,
      ),
    ).toEqual({ email: 'email' });
    expect(
      fieldErrorsFromBody(
        {
          issues: [
            { path: 'message', message: 'x' },
            { path: 'consentVersion', message: 'y' },
            { path: 'message.0', message: 'again' },
          ],
        },
        CONTACT_FIELDS,
      ),
    ).toEqual({ message: 'invalid', consent: 'consent' });
    // The old `fields` shape and array paths are not part of the contract any more.
    expect(fieldErrorsFromBody({ fields: { message: 'x' } }, CONTACT_FIELDS)).toEqual({});
    expect(fieldErrorsFromBody({ issues: [{ path: ['email'] }] }, CONTACT_FIELDS)).toEqual({});
    expect(fieldErrorsFromBody('garbage', CONTACT_FIELDS)).toEqual({});
  });
});

describe('honeypot', () => {
  it('is called fax_only, not a name browsers autofill', () => {
    expect(HONEYPOT_FIELD).toBe('fax_only');
    expect(HONEYPOT_FIELD).not.toMatch(/website|url|email|name/i);
  });

  it('an empty trap is left out of the payload, a filled one is not accepted', () => {
    const ok = validateContact(contact, 'en');
    expect(ok.ok && ok.data.fax_only).toBeFalsy();
    expect(validateContact({ ...contact, fax_only: 'x' }, 'en').ok).toBe(false);
  });
});

describe('confirmOutcomeFromStatus', () => {
  it('maps the confirm route statuses', () => {
    expect(confirmOutcomeFromStatus(200)).toBe('success');
    expect(confirmOutcomeFromStatus(404)).toBe('invalid');
    expect(confirmOutcomeFromStatus(422)).toBe('invalid');
    expect(confirmOutcomeFromStatus(429)).toBe('rateLimited');
    expect(confirmOutcomeFromStatus(500)).toBe('error');
  });
});

describe('submitLead', () => {
  afterEach(() => vi.unstubAllGlobals());

  const payload = () => {
    const r = validateContact(contact, 'en');
    if (!r.ok) throw new Error('fixture invalid');
    return r.data;
  };

  it('posts JSON to the same-origin public route and reports success', async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const outcome = await submitLead('contact', payload(), CONTACT_FIELDS);
    expect(outcome).toEqual({ kind: 'success' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/public/contact');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toMatchObject({ email: 'ana@padaria.example' });
  });

  it('turns a network failure into an error outcome without throwing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    expect(await submitLead('waitlist', payload(), WAITLIST_FIELDS)).toEqual({ kind: 'error' });
  });

  it('maps a 429 with a non-JSON body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('slow down', { status: 429 })),
    );
    expect(await submitLead('contact', payload(), CONTACT_FIELDS)).toEqual({ kind: 'rateLimited' });
  });
});

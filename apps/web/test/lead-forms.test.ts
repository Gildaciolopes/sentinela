import { CONSENT_VERSION } from '@sentinela/schemas';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CONTACT_FIELDS,
  WAITLIST_FIELDS,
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
  website: '',
};
const contact: ContactValues = {
  name: 'Ana Souza',
  email: 'ana@padaria.example',
  message: 'Quero entender como funciona.',
  consent: true,
  website: '',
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
    const r = validateWaitlist({ ...waitlist, website: 'http://spam.example' }, 'en');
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

  it('reads field errors from `issues` and `fields` bodies, ignoring unknown fields', () => {
    expect(
      fieldErrorsFromBody({ issues: [{ path: ['email'] }, { path: ['nope'] }] }, CONTACT_FIELDS),
    ).toEqual({ email: 'email' });
    expect(fieldErrorsFromBody({ fields: { message: 'x', consent: 'y' } }, CONTACT_FIELDS)).toEqual(
      {
        message: 'invalid',
        consent: 'consent',
      },
    );
    expect(fieldErrorsFromBody('garbage', CONTACT_FIELDS)).toEqual({});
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

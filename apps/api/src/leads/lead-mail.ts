const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
export const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);

export interface LeadMailInput {
  kind: 'WAITLIST' | 'CONTACT';
  name: string;
  email: string;
  businessType: string | null;
  units: number | null;
  city: string | null;
  message: string | null;
  locale: string;
}

interface Message {
  subject: string;
  text: string;
  html?: string;
}

/** Strips line breaks so a submitted value can never inject a header or fake a line. */
const oneLine = (value: string): string => value.replace(/[\r\n]+/g, ' ');

function fields(lead: LeadMailInput): [string, string][] {
  const rows: [string, string | null][] = [
    ['Type', lead.kind],
    ['Name', lead.name],
    ['E-mail', lead.email],
    ['Business', lead.businessType],
    ['Units', lead.units === null ? null : String(lead.units)],
    ['City', lead.city],
    ['Locale', lead.locale],
    ['Message', lead.message],
  ];
  return rows.filter((r): r is [string, string] => r[1] !== null && r[1] !== '');
}

/** Message to the owner of the site. Plain text plus an HTML copy with every value escaped. */
export function buildLeadNotification(lead: LeadMailInput): Message {
  const rows = fields(lead);
  const what = lead.kind === 'WAITLIST' ? 'waitlist sign-up' : 'contact message';
  return {
    subject: `[Sentinela] New ${what}: ${oneLine(lead.name).slice(0, 80)}`,
    text: rows.map(([k, v]) => `${k}: ${v}`).join('\n'),
    html: `<table>${rows
      .map(
        ([k, v]) =>
          `<tr><th align="left">${escapeHtml(k)}</th><td>${escapeHtml(v).replace(/\n/g, '<br>')}</td></tr>`,
      )
      .join('')}</table>`,
  };
}

/** Waitlist confirmation link. Locale-specific path: the page is `/lista-de-espera/confirmar` in pt-BR. */
export function confirmationLink(webUrl: string, locale: string, token: string): string {
  const path = locale === 'en' ? '/en/waitlist/confirm' : '/lista-de-espera/confirmar';
  return `${webUrl}${path}?token=${encodeURIComponent(token)}`;
}

/**
 * Double opt-in e-mail to the visitor. Fixed wording plus the link, nothing the visitor typed (no
 * name, no free text): the form is public, so anything echoed here would let a stranger make us
 * send arbitrary text to a third party's address. Contact messages get no confirmation at all.
 */
export function buildWaitlistConfirmation(locale: string, link: string): Message {
  if (locale === 'en') {
    return {
      subject: 'Confirm your place on the Sentinela waitlist',
      text: [
        'Hello,',
        '',
        'Someone asked to add this address to the Sentinela waitlist. To confirm that it was you, open the link below and press the confirm button (valid for 7 days):',
        '',
        link,
        '',
        'Sentinela is still in validation. After you confirm we will write to you when pilot spots open, and we do not share your e-mail.',
        'If it was not you, ignore this message: nothing is sent unless you confirm, and unconfirmed requests are deleted after 30 days.',
      ].join('\n'),
    };
  }
  return {
    subject: 'Confirme sua vaga na lista de espera do Sentinela',
    text: [
      'Olá,',
      '',
      'Alguém pediu para incluir este endereço na lista de espera do Sentinela. Para confirmar que foi você, abra o link abaixo e use o botão de confirmar (válido por 7 dias):',
      '',
      link,
      '',
      'O Sentinela ainda está em validação. Depois que você confirmar, escreveremos quando abrirem vagas de piloto, e não compartilhamos seu e-mail.',
      'Se não foi você, ignore esta mensagem: nada é enviado sem a sua confirmação, e pedidos não confirmados são apagados após 30 dias.',
    ].join('\n'),
  };
}

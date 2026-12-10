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

/** Confirmation to the visitor, in their language: what was received and what happens next. */
export function buildLeadConfirmation(lead: LeadMailInput): Message {
  const name = oneLine(lead.name);
  if (lead.locale === 'en') {
    return lead.kind === 'WAITLIST'
      ? {
          subject: 'You are on the Sentinela waitlist',
          text: [
            `Hi ${name},`,
            ``,
            `We received your request to join the Sentinela waitlist.`,
            `Sentinela is still in validation. We will write to you once from this address when pilot spots open, and we will not share your e-mail.`,
            `If you did not ask for this, ignore this message and nothing more will be sent.`,
          ].join('\n'),
        }
      : {
          subject: 'We received your message',
          text: [
            `Hi ${name},`,
            ``,
            `We received your message and will answer by e-mail, usually within a few business days.`,
            `If you did not send it, ignore this message.`,
          ].join('\n'),
        };
  }
  return lead.kind === 'WAITLIST'
    ? {
        subject: 'Você está na lista de espera do Sentinela',
        text: [
          `Olá, ${name},`,
          ``,
          `Recebemos seu pedido para entrar na lista de espera do Sentinela.`,
          `O Sentinela ainda está em validação. Escreveremos uma vez para este endereço quando abrirem vagas de piloto, e não compartilhamos seu e-mail.`,
          `Se você não pediu isso, ignore esta mensagem e nada mais será enviado.`,
        ].join('\n'),
      }
    : {
        subject: 'Recebemos sua mensagem',
        text: [
          `Olá, ${name},`,
          ``,
          `Recebemos sua mensagem e responderemos por e-mail, em geral em alguns dias úteis.`,
          `Se não foi você quem enviou, ignore esta mensagem.`,
        ].join('\n'),
      };
}

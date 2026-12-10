import { Inject, Injectable, Logger } from '@nestjs/common';
import nodemailer, { type Transporter } from 'nodemailer';
import { CONFIG, type MailConfig } from '../config.js';

export interface InvitationMail {
  to: string;
  tenantName: string;
  role: 'OWNER' | 'ADMIN';
  link: string;
  expiresAt: Date;
}

/** Builds the invitation message. Pure, so the wording is testable without SMTP. */
export function buildInvitationMessage(mail: InvitationMail): { subject: string; text: string } {
  const papel = mail.role === 'OWNER' ? 'proprietário' : 'administrador';
  const validade = mail.expiresAt.toISOString().slice(0, 10);
  return {
    subject: `Convite para o Sentinela: ${mail.tenantName}`,
    text: [
      `Olá,`,
      ``,
      `Você foi convidado(a) para acompanhar a refrigeração de ${mail.tenantName} no Sentinela, como ${papel}.`,
      `Crie sua senha pelo link abaixo (uso único, válido até ${validade}):`,
      ``,
      mail.link,
      ``,
      `Se você não esperava este convite, ignore esta mensagem.`,
      ``,
      `---`,
      `English: you were invited to ${mail.tenantName} on Sentinela. Use the link above (single use, valid until ${validade}) to set your password.`,
    ].join('\n'),
  };
}

@Injectable()
export class MailerService {
  private readonly logger = new Logger(MailerService.name);
  private readonly transport: Transporter;

  constructor(@Inject(CONFIG) private readonly config: MailConfig) {
    this.transport = nodemailer.createTransport({
      host: config.smtpHost,
      port: config.smtpPort,
      secure: config.smtpSecure,
      ...(config.smtpUser && config.smtpPassword
        ? { auth: { user: config.smtpUser, pass: config.smtpPassword } }
        : {}),
    });
  }

  /** Sends one message; rejects on SMTP errors so the caller can retry. */
  async sendMessage(message: {
    to: string;
    subject: string;
    text: string;
    html?: string;
  }): Promise<void> {
    await this.transport.sendMail({
      from: this.config.mailFrom,
      to: message.to,
      subject: message.subject,
      text: message.text,
      ...(message.html ? { html: message.html } : {}),
    });
  }

  async sendInvitation(mail: InvitationMail): Promise<void> {
    const { subject, text } = buildInvitationMessage(mail);
    await this.transport.sendMail({ from: this.config.mailFrom, to: mail.to, subject, text });
    // The link carries the token, so it is never logged.
    this.logger.log(`invitation e-mail sent to ${mail.to}`);
  }
}

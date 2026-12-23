// Envoi d'emails par SMTP (SendPulse, Brevo, Mailgun, Gmail… : n'importe quel service SMTP).
// Variables : SMTP_HOST, SMTP_PORT (465 = TLS direct, 587 = STARTTLS), SMTP_USER, SMTP_PASSWORD, SMTP_FROM (« Oodo <no-reply@domaine> »).
// Sans SMTP_HOST, aucun email n'est envoyé.
import nodemailer from 'nodemailer';

export function createMailer(env = process.env) {
  const host = String(env.SMTP_HOST || '').trim();
  if (!host) return null;
  const from = String(env.SMTP_FROM || '').trim();
  if (!from) throw new Error('SMTP : SMTP_FROM est requis (ex. Oodo <no-reply@votre-domaine>)');
  const port = Number(env.SMTP_PORT) || 587;
  const secure = env.SMTP_SECURE ? env.SMTP_SECURE === 'true' : port === 465;
  const transport = nodemailer.createTransport({
    host, port, secure,
    requireTLS: !secure && env.SMTP_REQUIRE_TLS !== 'false',
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD || '' } : undefined,
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
    tls: { rejectUnauthorized: env.SMTP_ALLOW_SELF_SIGNED !== 'true' },
  });
  return {
    name: 'smtp',
    async send(to, subject, text) {
      await transport.sendMail({ from, to, subject, text });
    },
  };
}

export const isEmail = value => typeof value === 'string' && value.length <= 254 && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]{2,}$/.test(value);

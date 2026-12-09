import nodemailer, { Transporter } from 'nodemailer';
import { env, isTest } from '../config/env';
import { logger } from '../config/logger';

let transporter: Transporter | null = null;
let warnedAboutMissingHost = false;

function getTransporter(): Transporter {
  if (transporter) return transporter;
  if (isTest || !env.SMTP_HOST) {
    if (!isTest && !warnedAboutMissingHost) {
      warnedAboutMissingHost = true;
      logger.warn(
        'SMTP_HOST is not configured; emails are serialized to the log instead of being delivered. ' +
          'Set SMTP_HOST/SMTP_PORT (and SMTP_USER/SMTP_PASSWORD) for real delivery.',
      );
    }
    transporter = nodemailer.createTransport({ jsonTransport: true });
  } else {
    transporter = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      ignoreTLS: env.NODE_ENV !== 'production',
      // A host that silently drops the SMTP ports must fail fast instead of
      // holding a socket open until the request times out.
      connectionTimeout: SEND_TIMEOUT_MS,
      greetingTimeout: SEND_TIMEOUT_MS,
      socketTimeout: SEND_TIMEOUT_MS,
      auth:
        process.env.SMTP_USER && process.env.SMTP_PASSWORD
          ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD }
          : undefined,
    });
  }
  return transporter;
}

/** Hard ceiling on one delivery attempt, connection included. */
const SEND_TIMEOUT_MS = 5000;

async function send(to: string, subject: string, text: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const attempt = getTransporter().sendMail({ from: env.SMTP_FROM, to, subject, text });
    const ceiling = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`email delivery exceeded ${SEND_TIMEOUT_MS}ms`)), SEND_TIMEOUT_MS);
    });
    await Promise.race([attempt, ceiling]);
  } catch (error) {
    // Mail failure must not leak whether an account exists, and must not break
    // the request. Log without the recipient address.
    logger.error({ err: error, subject }, 'email delivery failed');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const mailer = {
  sendPasswordResetCode: (to: string, code: string, ttlMinutes: number) =>
    send(
      to,
      'Smart Academic Advisor - password reset code',
      `Your password reset code is ${code}\n` +
        `It expires in ${ttlMinutes} minutes and can be used once.\n` +
        'If you did not request it, ignore this message; your password stays unchanged.',
    ),
  sendEscalation: (to: string, ticketNo: string) =>
    send(
      to,
      `Academic advising escalation ${ticketNo}`,
      `A new advising case (${ticketNo}) needs review. Open the advisor workspace to continue.`,
    ),
  sendWelcome: (to: string, temporaryPassword: string) =>
    send(
      to,
      'Smart Academic Advisor - account created',
      `Your account was created. Sign in and change the temporary password immediately.\n` +
        `Temporary password: ${temporaryPassword}`,
    ),
  sendAnnouncement: (to: string, title: string, body: string) =>
    send(to, `Smart Academic Advisor - ${title}`, body),
  isConfigured: () => Boolean(env.SMTP_HOST) || isTest,
  _setTransport: (value: Transporter | null) => {
    transporter = value;
  },
};

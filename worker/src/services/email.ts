import type { Env } from '../types';

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface EmailDispatchResult {
  ok: boolean;
  status?: number;
  error?: string;
}

/**
 * Sends transactional email via Resend (default) or Brevo using Worker secrets,
 * returning provider status & error details without logging secrets or OTPs.
 */
export async function sendEmailDetailed(
  env: Env,
  message: EmailMessage,
  fetchImpl: typeof fetch = fetch
): Promise<EmailDispatchResult> {
  const apiKey = env.EMAIL_API_KEY;
  if (!apiKey) {
    console.warn('EMAIL_API_KEY is not configured; skipping email dispatch.');
    return { ok: false, error: 'EMAIL_API_KEY is not configured.' };
  }

  const provider = (env.EMAIL_PROVIDER ?? 'resend').toLowerCase();
  const from = env.EMAIL_FROM ?? 'Azhar Kashaf Center <onboarding@resend.dev>';

  try {
    let res: Response;
    if (provider === 'brevo') {
      const match = from.match(/^(.*)<([^>]+)>$/);
      const senderName = match ? match[1].trim() : 'Azhar Kashaf Center';
      const senderEmail = match ? match[2].trim() : from.trim();

      res = await fetchImpl('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          sender: { name: senderName, email: senderEmail },
          to: [{ email: message.to }],
          subject: message.subject,
          htmlContent: message.html,
          textContent: message.text,
        }),
      });
    } else {
      res = await fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from,
          to: [message.to],
          subject: message.subject,
          html: message.html,
          text: message.text,
        }),
      });
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      let errMsg = errBody.slice(0, 200);
      try {
        const parsed = JSON.parse(errBody) as { message?: string; error?: string };
        if (parsed?.message) errMsg = parsed.message;
        else if (parsed?.error) errMsg = parsed.error;
      } catch {
        // keep raw text snippet
      }
      console.warn(`Email dispatch failed (${provider} HTTP ${res.status}): ${errMsg || 'unknown error'}`);
      return { ok: false, status: res.status, error: errMsg || `HTTP ${res.status}` };
    }

    return { ok: true, status: res.status };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'unknown error';
    console.warn(`Email dispatch failed (${provider}): ${msg}`);
    return { ok: false, error: msg };
  }
}

/**
 * Sends transactional email via Resend (default) or Brevo using Worker secrets.
 * Never logs secrets or sensitive tokens.
 */
export async function sendEmail(env: Env, message: EmailMessage, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const result = await sendEmailDetailed(env, message, fetchImpl);
  return result.ok;
}

export function buildPasswordResetEmail(resetUrl: string, appName = 'Azhar Kashaf Center'): {
  subject: string;
  html: string;
  text: string;
} {
  return {
    subject: `${appName} — Admin Password Reset`,
    text: `You requested a password reset for the ${appName} admin panel.\n\nOpen this one-time link within 30 minutes:\n${resetUrl}\n\nIf you did not request this, you can safely ignore this email.`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; color: #0A1832;">
        <h2 style="margin: 0 0 12px; color: #0A1832;">${appName} — Password Reset</h2>
        <p style="margin: 0 0 16px; color: #334155;">A password reset was requested for your admin account. This link works once and expires in <strong>30 minutes</strong>.</p>
        <p style="margin: 24px 0;">
          <a href="${resetUrl}" style="background:#0A1832;color:#D9A441;padding:12px 20px;text-decoration:none;border-radius:8px;font-weight:bold;display:inline-block;">Reset Admin Password</a>
        </p>
        <p style="font-size: 12px; color: #64748B;">If the button doesn't work, copy this URL:<br>${resetUrl}</p>
      </div>
    `,
  };
}

export function buildStorageAlertEmail(params: {
  usedBytes: number;
  limitBytes: number;
  triggerPct: number;
  appName?: string;
}): { subject: string; html: string; text: string } {
  const appName = params.appName ?? 'Azhar Kashaf Center';
  const usedGb = (params.usedBytes / (1024 ** 3)).toFixed(2);
  const limitGb = (params.limitBytes / (1024 ** 3)).toFixed(1);
  const pct = ((params.usedBytes / params.limitBytes) * 100).toFixed(1);

  return {
    subject: `${appName} — Storage Usage at ${pct}% (${usedGb} GB / ${limitGb} GB)`,
    text: `${appName} R2 storage usage has reached ${usedGb} GB (${pct}% of ${limitGb} GB).\n\nOldest uploaded files will begin auto-cleaning automatically once usage passes ${params.triggerPct}%.`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; color: #0A1832;">
        <h2 style="margin: 0 0 12px; color: #0A1832;">${appName} — Storage Warning (${pct}%)</h2>
        <p style="margin: 0 0 12px; color: #334155;">Your Cloudflare R2 bucket usage is currently <strong>${usedGb} GB / ${limitGb} GB</strong>.</p>
        <p style="margin: 0; color: #334155;">Auto-cleanup deletes oldest files first once usage crosses <strong>${params.triggerPct}%</strong>. Download any important older files before cleanup runs.</p>
      </div>
    `,
  };
}

export function buildEmailChangeOtpEmail(params: {
  otp: string;
  newEmailMasked: string;
  appName?: string;
}): { subject: string; html: string; text: string } {
  const appName = params.appName ?? 'Azhar Kashaf Center';
  return {
    subject: `${appName} — Owner Email Change Verification Code`,
    text: `Your 6-digit verification code to change the ${appName} owner email to ${params.newEmailMasked} is: ${params.otp}\n\nThis code expires in 10 minutes and can only be used once.\nIf you did not request this change, secure your admin account immediately.`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; color: #0A1832;">
        <h2 style="margin: 0 0 12px; color: #0A1832;">${appName} — Email Change OTP</h2>
        <p style="margin: 0 0 16px; color: #334155;">Enter this 6-digit code to confirm changing your owner email to <strong>${params.newEmailMasked}</strong>. It expires in <strong>10 minutes</strong>.</p>
        <div style="background:#0A1832;color:#D9A441;padding:16px 24px;border-radius:10px;font-size:28px;font-weight:bold;letter-spacing:8px;text-align:center;margin:20px 0;">${params.otp}</div>
        <p style="font-size: 12px; color: #64748B;">Never share this code with anyone. If you did not request this, change your admin password immediately.</p>
      </div>
    `,
  };
}

export function buildEmailChangedNoticeEmail(params: {
  oldEmailMasked: string;
  newEmailMasked: string;
  appName?: string;
}): { subject: string; html: string; text: string } {
  const appName = params.appName ?? 'Azhar Kashaf Center';
  return {
    subject: `${appName} — Owner Email Address Changed`,
    text: `Security notice: The owner email for ${appName} was changed from ${params.oldEmailMasked} to ${params.newEmailMasked}.\n\nIf you did not authorize this change, please contact support and revoke all active sessions immediately.`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; color: #0A1832;">
        <h2 style="margin: 0 0 12px; color: #0A1832;">${appName} — Owner Email Updated</h2>
        <p style="margin: 0 0 12px; color: #334155;">This is a security notice confirming that your admin owner email was changed from <strong>${params.oldEmailMasked}</strong> to <strong>${params.newEmailMasked}</strong>.</p>
        <p style="font-size: 12px; color: #64748B;">If you did not make this change, revoke all active admin sessions immediately.</p>
      </div>
    `,
  };
}

import nodemailer from 'nodemailer';

// Two ways to send, picked by env vars:
//
//   - Brevo's HTTPS API (BREVO_API_KEY set) -- the production path. Render's
//     Free instance type blocks outbound SMTP ports (25, 465, 587), so plain
//     SMTP can never connect from there. An HTTPS API on port 443 isn't
//     blocked. Brevo's free plan allows 300 emails/day, no card needed.
//   - Plain SMTP (SMTP_HOST set) -- still works for local dev or any host
//     that allows SMTP.
//
// Neither set: log and skip, same as before.

let transporter;

function getTransporter() {
  if (!process.env.SMTP_HOST) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT) || 587,
      secure: process.env.SMTP_SECURE === 'true',
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    });
  }
  return transporter;
}

// SMTP_FROM is "Name <address>" (or just an address). Brevo's API wants the
// two parts separately, so split it once here.
function parseFrom(value) {
  const fallback = { name: 'Whispers App', email: 'noreply@whispers.app' };
  if (!value) return fallback;
  const match = value.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (match) return { name: match[1].trim() || fallback.name, email: match[2].trim() };
  return { name: fallback.name, email: value.trim() };
}

async function sendViaBrevo({ to, subject, text }) {
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': process.env.BREVO_API_KEY,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      sender: parseFrom(process.env.SMTP_FROM),
      to: [{ email: to }],
      subject,
      textContent: text,
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`brevo responded ${res.status}: ${body.slice(0, 200)}`);
  }
}

// fail-open, same philosophy as isPasswordBreached in lib/password.js: a
// notification email should never block or fail whatever triggered it. No
// provider configured (true for local dev by default -- see .env.example)
// just logs and returns instead of throwing, so this is safe to call from
// anywhere without every caller needing its own try/catch.
export async function sendMail({ to, subject, text }) {
  try {
    if (process.env.BREVO_API_KEY) {
      await sendViaBrevo({ to, subject, text });
      return;
    }

    const client = getTransporter();
    if (!client) {
      console.log(`[mailer] email not configured, skipping email to ${to}: ${subject}`);
      return;
    }
    await client.sendMail({
      from: process.env.SMTP_FROM || 'Whispers App <noreply@whispers.app>',
      to,
      subject,
      text,
    });
  } catch (err) {
    console.warn('failed to send email (continuing anyway):', err.message);
  }
}

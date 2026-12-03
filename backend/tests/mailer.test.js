import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const sendMailMock = vi.fn();
const createTransportMock = vi.fn(() => ({ sendMail: sendMailMock }));

vi.mock('nodemailer', () => ({
  default: { createTransport: createTransportMock },
}));

const { sendMail } = await import('../src/lib/mailer.js');

// mirrors password.test.js's isPasswordBreached suite: fail-open behavior
// (never throws, regardless of whether SMTP is configured or the send
// itself fails) is the thing actually being guaranteed here, matching the
// same philosophy documented in lib/password.js
describe('sendMail', () => {
  const originalSmtpHost = process.env.SMTP_HOST;

  beforeEach(() => {
    sendMailMock.mockReset();
    createTransportMock.mockClear();
    delete process.env.SMTP_HOST;
  });

  afterEach(() => {
    if (originalSmtpHost === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = originalSmtpHost;
  });

  it('fails open (resolves without sending) when SMTP_HOST is not configured', async () => {
    await expect(sendMail({ to: 'a@example.com', subject: 'hi', text: 'hello' })).resolves.toBeUndefined();
    expect(sendMailMock).not.toHaveBeenCalled();
  });

  it('sends through the configured transport when SMTP_HOST is set', async () => {
    process.env.SMTP_HOST = 'smtp.example.com';
    sendMailMock.mockResolvedValue({});

    await sendMail({ to: 'a@example.com', subject: 'hi', text: 'hello' });

    expect(sendMailMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'a@example.com', subject: 'hi', text: 'hello' })
    );
  });

  it('fails open (does not throw) when the transport itself rejects', async () => {
    process.env.SMTP_HOST = 'smtp.example.com';
    sendMailMock.mockRejectedValue(new Error('smtp down'));

    await expect(sendMail({ to: 'a@example.com', subject: 'hi', text: 'hello' })).resolves.toBeUndefined();
  });
});

describe('sendMail via Brevo', () => {
  const originalKey = process.env.BREVO_API_KEY;
  const originalFrom = process.env.SMTP_FROM;
  const originalFetch = global.fetch;

  beforeEach(() => {
    sendMailMock.mockReset();
    process.env.BREVO_API_KEY = 'test-key';
    process.env.SMTP_FROM = 'Whispers App <family@example.com>';
    process.env.SMTP_HOST = 'smtp.example.com';
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.BREVO_API_KEY;
    else process.env.BREVO_API_KEY = originalKey;
    if (originalFrom === undefined) delete process.env.SMTP_FROM;
    else process.env.SMTP_FROM = originalFrom;
    delete process.env.SMTP_HOST;
  });

  it('sends over the HTTPS API instead of SMTP when BREVO_API_KEY is set', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 201, text: async () => '' });

    await sendMail({ to: 'a@example.com', subject: 'hi', text: 'hello' });

    expect(sendMailMock).not.toHaveBeenCalled();
    const [url, options] = global.fetch.mock.calls[0];
    expect(url).toBe('https://api.brevo.com/v3/smtp/email');
    expect(options.headers['api-key']).toBe('test-key');
    expect(JSON.parse(options.body)).toEqual({
      sender: { name: 'Whispers App', email: 'family@example.com' },
      to: [{ email: 'a@example.com' }],
      subject: 'hi',
      textContent: 'hello',
    });
  });

  it('fails open when Brevo rejects the request', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 401, text: async () => 'unauthorized' });
    await expect(sendMail({ to: 'a@example.com', subject: 'hi', text: 'hello' })).resolves.toBeUndefined();
  });

  it('fails open when the network call throws', async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error('network down'));
    await expect(sendMail({ to: 'a@example.com', subject: 'hi', text: 'hello' })).resolves.toBeUndefined();
  });
});

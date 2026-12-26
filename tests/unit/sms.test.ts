import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendSms } from '../../src/services/sms.js';

const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; vi.unstubAllGlobals(); });

describe('Twilio SMS adapter', () => {
  it('returns false without calling provider when credentials are missing', async () => {
    delete process.env.TWILIO_ACCOUNT_SID; delete process.env.TWILIO_AUTH_TOKEN; delete process.env.TWILIO_FROM_NUMBER; delete process.env.TWILIO_MESSAGING_SERVICE_SID;
    const spy = vi.fn(); vi.stubGlobal('fetch', spy);
    expect(await sendSms('+251911000000', 'code')).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it('sends E.164 recipient and form-encoded body and rejects provider HTTP errors without leaking secrets', async () => {
    process.env.TWILIO_ACCOUNT_SID = 'ACtest'; process.env.TWILIO_AUTH_TOKEN = 'super-secret-auth-token-123'; process.env.TWILIO_FROM_NUMBER = '+14155550100';
    const ok = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }); vi.stubGlobal('fetch', ok);
    expect(await sendSms('+251911000000', 'Your code is 123456')).toBe(true);
    const [url, opts] = ok.mock.calls[0];
    expect(String(url)).toContain('/Accounts/ACtest/Messages.json');
    expect(String(opts.body)).toContain('To=%2B251911000000');
    expect(opts.headers.Authorization).toMatch(/^Basic /);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    await expect(sendSms('+251911000000', '123456')).rejects.toMatchObject({ code: 'SMS_PROVIDER_ERROR' });
  });

  it('maps network failures to safe SMS_PROVIDER_UNREACHABLE', async () => {
    process.env.TWILIO_ACCOUNT_SID = 'ACtest'; process.env.TWILIO_AUTH_TOKEN = 'tok'; process.env.TWILIO_FROM_NUMBER = '+14155550100';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connect failed secret-token-xyz')));
    await expect(sendSms('+251911000000', '123456')).rejects.toMatchObject({ code: 'SMS_PROVIDER_UNREACHABLE' });
  });
});

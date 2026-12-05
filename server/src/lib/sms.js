// SMS delivery for step-up OTPs.
//
// Providers implement send(number, message). The dev provider only logs to the
// server console and is never allowed in production. MSG91 (India) requires a
// DLT-registered template; keep its text here so it is reviewed with the code.

export const SMS_TEMPLATES = {
  stepUp: {
    // Register this exact text (with the {otp} variable) as a DLT template in India.
    text: 'Your Campus Desk verification code is {otp}. It is valid for 5 minutes. Do not share it with anyone.',
    dltTemplateId: process.env.MSG91_DLT_TEMPLATE_ID || '',
    senderId: process.env.MSG91_SENDER_ID || '',
  },
};

export class SmsProvider {
  async send(_number, _message) {
    throw new Error('SmsProvider.send must be implemented.');
  }
}

// Tests and local development read the most recent messages from this outbox.
export const devSmsOutbox = [];

export class DevSmsProvider extends SmsProvider {
  async send(number, message) {
    devSmsOutbox.push({ number, message, at: new Date() });
    if (devSmsOutbox.length > 50) devSmsOutbox.shift();
    console.info(`[dev-sms] ${number}: ${message}`);
    return { provider: 'dev', delivered: true };
  }
}

export class Msg91SmsProvider extends SmsProvider {
  constructor({ authKey, senderId, templateId } = {}) {
    super();
    this.authKey = authKey;
    this.senderId = senderId;
    this.templateId = templateId;
  }

  async send(number, message, otp) {
    if (!this.authKey || !this.templateId) throw new Error('MSG91 is not configured: set MSG91_AUTH_KEY and MSG91_DLT_TEMPLATE_ID.');
    const recipient = String(number).replace(/\D/g, '');
    if (!/^\d{10,15}$/.test(recipient)) throw new Error('The registered mobile number is invalid for SMS delivery.');
    const response = await fetch('https://control.msg91.com/api/v5/flow/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authkey: this.authKey },
      body: JSON.stringify({
        template_id: this.templateId,
        short_url: '0',
        sender: this.senderId,
        recipients: [{ mobiles: recipient, otp, message }],
      }),
    });
    const body = await response.text();
    if (!response.ok) throw new Error(`MSG91 rejected the SMS (${response.status}): ${body.slice(0, 300)}`);
    return { provider: 'msg91', delivered: true, response: body.slice(0, 300) };
  }
}

let provider;

export function getSmsProvider() {
  if (provider) return provider;
  const selected = (process.env.SMS_PROVIDER || 'dev').toLowerCase();
  if (selected === 'msg91') {
    provider = new Msg91SmsProvider({
      authKey: process.env.MSG91_AUTH_KEY,
      senderId: process.env.MSG91_SENDER_ID,
      templateId: process.env.MSG91_DLT_TEMPLATE_ID,
    });
  } else if (selected === 'dev') {
    provider = new DevSmsProvider();
  } else {
    throw new Error(`Unknown SMS_PROVIDER "${selected}". Use "msg91" or "dev".`);
  }
  return provider;
}

export function assertSmsConfiguration() {
  const selected = (process.env.SMS_PROVIDER || 'dev').toLowerCase();
  if (process.env.NODE_ENV === 'production' && selected !== 'msg91') {
    throw new Error('SMS_PROVIDER must be "msg91" in production; the dev provider logs OTPs and is refused.');
  }
  if (process.env.NODE_ENV === 'production') {
    for (const key of ['MSG91_AUTH_KEY', 'MSG91_SENDER_ID', 'MSG91_DLT_TEMPLATE_ID']) {
      if (!process.env[key]) throw new Error(`${key} is required when SMS_PROVIDER=msg91.`);
    }
  }
}

export function buildStepUpMessage(otp) {
  return SMS_TEMPLATES.stepUp.text.replace('{otp}', otp);
}

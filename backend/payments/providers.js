import { createHmac, timingSafeEqual } from 'node:crypto';

const definitions = {
  'orange-money': { label: 'Orange Money', env: 'ORANGE_MONEY' },
  'mtn-money': { label: 'MTN MoMo', env: 'MTN_MOMO' },
  'moov-money': { label: 'Moov Money', env: 'MOOV_MONEY' },
  wave: { label: 'Wave', env: 'WAVE' },
};

export function providerForMethod(method) {
  return Object.entries(definitions).find(([, provider]) => provider.label === method)?.[0] || null;
}

export function getPaymentProvider(provider, env = process.env) {
  const definition = definitions[provider];
  if (!definition) throw new RangeError('Prestataire de paiement inconnu');
  const prefix = definition.env;
  const apiUrl = env[`${prefix}_API_URL`];
  const apiKey = env[`${prefix}_API_KEY`];
  const webhookSecret = env[`${prefix}_WEBHOOK_SECRET`];

  return {
    configured: Boolean(apiUrl && apiKey && webhookSecret),
    async createPayment({ reference, amount, phone, callbackUrl, returnUrl }) {
      if (!apiUrl || !apiKey || !webhookSecret) {
        const error = new Error(`Le prestataire ${definition.label} n'est pas configuré`);
        error.status = 503;
        throw error;
      }
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ reference, amount, currency: 'XOF', phone, callbackUrl, returnUrl }),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error(`Le prestataire ${definition.label} a refusé la demande de paiement`);
      const result = await response.json();
      const returnedReference = result.reference || reference;
      if (returnedReference !== reference) throw new Error(`Référence de paiement inattendue pour ${definition.label}`);
      const checkoutUrl = result.checkoutUrl || result.checkout_url || null;
      if (checkoutUrl && new URL(checkoutUrl).protocol !== 'https:') {
        throw new Error(`URL de paiement non sécurisée pour ${definition.label}`);
      }
      return { reference, checkoutUrl };
    },
    verifyWebhook(rawBody, signature) {
      if (!webhookSecret || typeof signature !== 'string') return false;
      const expected = createHmac('sha256', webhookSecret).update(rawBody).digest();
      let received;
      try {
        received = Buffer.from(signature.replace(/^sha256=/, ''), 'hex');
      } catch {
        return false;
      }
      return expected.length === received.length && timingSafeEqual(expected, received);
    },
  };
}

export function supportedPaymentProviders() {
  return Object.entries(definitions).map(([id, definition]) => ({ id, method: definition.label }));
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { getPaymentProvider, providerForMethod } from './providers.js';

test('provider adapters map checkout methods and verify signed webhooks', () => {
  const provider = getPaymentProvider('orange-money', {
    ORANGE_MONEY_API_URL: 'https://gateway.example/payments',
    ORANGE_MONEY_API_KEY: 'test-key',
    ORANGE_MONEY_WEBHOOK_SECRET: 'webhook-secret',
  });
  const rawBody = Buffer.from('{"event_id":"evt-1"}');
  const signature = createHmac('sha256', 'webhook-secret').update(rawBody).digest('hex');

  assert.equal(providerForMethod('Orange Money'), 'orange-money');
  assert.equal(provider.configured, true);
  assert.equal(provider.verifyWebhook(rawBody, signature), true);
  assert.equal(provider.verifyWebhook(rawBody, '00'), false);
  assert.equal(getPaymentProvider('wave', {}).configured, false);
});

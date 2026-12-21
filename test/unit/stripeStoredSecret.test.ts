// Stripe's stored JSON, parameter first (cost review item 8): the webhook
// signing secret is written back to wherever the JSON was read from, and with
// no parameter named (prod today) the old Secrets Manager road is unchanged.
// Every key and secret here is made up for the test.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ParameterNotFound, SSMClient } from '@aws-sdk/client-ssm';

const smSend = vi.fn();
vi.mock('../../src/aws.js', () => ({ secretsManager: { send: (c: unknown) => smSend(c) } }));

const endpoints = {
  list: vi.fn(async () => ({ data: [] as unknown[] })),
  create: vi.fn(async () => ({ id: 'we_new', secret: 'whsec_new' })),
  del: vi.fn(),
  update: vi.fn(),
};
vi.mock('stripe', () => ({
  default: class {
    webhookEndpoints = endpoints;
  },
}));

import { ensureWebhookEndpoint, initStripe } from '../../src/stripe.js';
import { resetStoredSecretsForTests } from '../../src/storedSecret.js';

const stored = JSON.stringify({ secret_key: 'sk_test_made_up' });
let ssmSend: ReturnType<typeof vi.spyOn>;

const cfg = (param?: string) =>
  ({
    envName: 'dev',
    publicOrigin: 'https://mcp.example.test',
    stripeSecretArn: 'arn:aws:secretsmanager:us-east-1:1:secret:osb/dev/stripe',
    storedParams: { stripe: param },
  }) as never;

const names = (calls: unknown[][]) => calls.map((c) => (c[0] as object).constructor.name);

beforeEach(() => {
  resetStoredSecretsForTests();
  smSend.mockReset();
  endpoints.create.mockClear();
  ssmSend = vi.spyOn(SSMClient.prototype, 'send');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('Stripe webhook secret write-back', () => {
  it('with no parameter named, reads and writes Secrets Manager exactly as before', async () => {
    smSend.mockResolvedValue({ SecretString: stored });
    initStripe(cfg(undefined));
    await ensureWebhookEndpoint(cfg(undefined));
    expect(ssmSend).not.toHaveBeenCalled();
    expect(names(smSend.mock.calls)).toEqual(['GetSecretValueCommand', 'PutSecretValueCommand']);
    const put = smSend.mock.calls[1][0] as { input: { SecretString: string } };
    expect(JSON.parse(put.input.SecretString)).toEqual({
      secret_key: 'sk_test_made_up',
      webhook_secret: 'whsec_new',
    });
  });

  it('while the parameter is not made yet, falls back and writes the secret', async () => {
    ssmSend.mockRejectedValue(new ParameterNotFound({ message: 'nf', $metadata: {} }) as never);
    smSend.mockResolvedValue({ SecretString: stored });
    initStripe(cfg('/osb/dev/stripe'));
    await ensureWebhookEndpoint(cfg('/osb/dev/stripe'));
    expect(names(smSend.mock.calls)).toEqual(['GetSecretValueCommand', 'PutSecretValueCommand']);
    expect(names(ssmSend.mock.calls)).toEqual(['GetParameterCommand']);
  });

  it('once the parameter exists, reads and writes the parameter and never the secret', async () => {
    ssmSend.mockImplementation((async (c: object) =>
      c.constructor.name === 'GetParameterCommand' ? { Parameter: { Value: stored } } : {}) as never);
    initStripe(cfg('/osb/dev/stripe'));
    await ensureWebhookEndpoint(cfg('/osb/dev/stripe'));
    expect(smSend).not.toHaveBeenCalled();
    expect(names(ssmSend.mock.calls)).toEqual(['GetParameterCommand', 'PutParameterCommand']);
    const put = ssmSend.mock.calls[1][0] as { input: { Name: string; Value: string; Type: string } };
    expect(put.input.Name).toBe('/osb/dev/stripe');
    expect(put.input.Type).toBe('SecureString');
    expect(JSON.parse(put.input.Value).webhook_secret).toBe('whsec_new');
  });
});

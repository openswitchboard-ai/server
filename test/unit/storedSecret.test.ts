// Parameter Store first, Secrets Manager while the parameter is not made yet
// (cost review item 8). Values here are made up for the test.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ParameterNotFound, SSMClient } from '@aws-sdk/client-ssm';

const smSend = vi.fn();
vi.mock('../../src/aws.js', () => ({ secretsManager: { send: (c: unknown) => smSend(c) } }));

import { readParameter, resetStoredSecretsForTests, writeParameter } from '../../src/storedSecret.js';
import { counterKeys, initCounterKeys } from '../../src/counter/keys.js';

const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);

let ssmSend: ReturnType<typeof vi.spyOn>;
let logs: string[];

beforeEach(() => {
  resetStoredSecretsForTests();
  smSend.mockReset();
  ssmSend = vi.spyOn(SSMClient.prototype, 'send');
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((s: unknown) => void logs.push(String(s)));
  delete process.env.COUNTER_LINK_HMAC_KEY;
  delete process.env.COUNTER_COOKIE_KEY;
});
afterEach(() => vi.restoreAllMocks());

const notFound = () => new ParameterNotFound({ message: 'not found', $metadata: {} });

describe('readParameter', () => {
  it('asks nothing when no parameter is named', async () => {
    expect(await readParameter(undefined)).toBeUndefined();
    expect(ssmSend).not.toHaveBeenCalled();
  });

  it('returns the decrypted value and says which road, by name only', async () => {
    ssmSend.mockResolvedValue({ Parameter: { Value: 'the-value' } } as never);
    expect(await readParameter('/osb/dev/jev')).toBe('the-value');
    const cmd = ssmSend.mock.calls[0][0] as { input: Record<string, unknown> };
    expect(cmd.input).toEqual({ Name: '/osb/dev/jev', WithDecryption: true });
    expect(logs).toEqual([
      JSON.stringify({ event: 'stored-secret-source', parameter: '/osb/dev/jev', from: 'parameter' }),
    ]);
    expect(logs.join()).not.toContain('the-value');
  });

  it('answers undefined while the parameter is not made yet, and says so once', async () => {
    ssmSend.mockRejectedValue(notFound() as never);
    expect(await readParameter('/osb/dev/jev')).toBeUndefined();
    expect(await readParameter('/osb/dev/jev')).toBeUndefined();
    expect(logs).toEqual([
      JSON.stringify({ event: 'stored-secret-source', parameter: '/osb/dev/jev', from: 'secret' }),
    ]);
  });

  it('throws any other failure rather than falling back', async () => {
    ssmSend.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }) as never);
    await expect(readParameter('/osb/dev/jev')).rejects.toThrow('denied');
  });

  it('reads in the region it is given', async () => {
    ssmSend.mockResolvedValue({ Parameter: { Value: 'k' } } as never);
    await readParameter('/openswitchboard/anthropic-api-key', 'ap-southeast-2');
    const client = ssmSend.mock.contexts[0] as SSMClient;
    expect(await client.config.region()).toBe('ap-southeast-2');
  });

  it('writes an encrypted parameter over the old value', async () => {
    ssmSend.mockResolvedValue({} as never);
    await writeParameter('/osb/dev/stripe', '{"secret_key":"x"}');
    const cmd = ssmSend.mock.calls[0][0] as { input: Record<string, unknown> };
    expect(cmd.input).toEqual({
      Name: '/osb/dev/stripe',
      Value: '{"secret_key":"x"}',
      Type: 'SecureString',
      Overwrite: true,
    });
  });
});

describe('counter keys, parameter first', () => {
  const cfg = (param?: string) =>
    ({ counterKeysSecretArn: 'arn:secret', storedParams: { counterKeys: param } }) as never;
  const stored = JSON.stringify({ link_hmac_key: HEX_A, cookie_key: HEX_B });

  it('uses the parameter when it exists, and never asks Secrets Manager', async () => {
    ssmSend.mockResolvedValue({ Parameter: { Value: stored } } as never);
    await initCounterKeys(cfg('/osb/dev/counter/keys'));
    expect(counterKeys().linkHmacKey.toString('hex')).toBe(HEX_A);
    expect(smSend).not.toHaveBeenCalled();
  });

  it('falls back to the secret while the parameter is not made yet', async () => {
    ssmSend.mockRejectedValue(notFound() as never);
    smSend.mockResolvedValue({ SecretString: stored });
    await initCounterKeys(cfg('/osb/dev/counter/keys'));
    expect(counterKeys().linkHmacKey.toString('hex')).toBe(HEX_A);
    expect(smSend).toHaveBeenCalledTimes(1);
  });

  it('reads the secret as before when no parameter is named', async () => {
    smSend.mockResolvedValue({ SecretString: stored });
    await initCounterKeys(cfg(undefined));
    expect(ssmSend).not.toHaveBeenCalled();
    expect(smSend).toHaveBeenCalledTimes(1);
  });
});

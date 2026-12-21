/**
 * PARAMETER STORE FIRST (cost review item 8, 22 December 2026).
 *
 * The hand-made secrets (counter keys, Jev, the known-image key, Stripe on
 * dev, the Claude API key) move from Secrets Manager to encrypted Parameter
 * Store entries that hold the same value: the same AWS-managed encryption,
 * the same task role reading it, for nothing a month instead of forty cents.
 *
 * Each read site asks readParameter first. A parameter that is not named, or
 * named but not made yet, answers undefined, and the site reads its Secrets
 * Manager secret as before. So the server can ship before the values are
 * copied, and the copy can happen at any time. Any other failure (no
 * permission, the service down) is thrown, as a Secrets Manager failure was:
 * a fallback there would hide a misconfiguration.
 *
 * Which road each one took is said once per parameter, by name only.
 * Values are never logged.
 */
import {
  GetParameterCommand,
  ParameterNotFound,
  PutParameterCommand,
  SSMClient,
} from '@aws-sdk/client-ssm';

const clients = new Map<string, SSMClient>();
const said = new Set<string>();

function client(region: string | undefined): SSMClient {
  const r = region ?? process.env.AWS_REGION ?? 'us-east-1';
  let c = clients.get(r);
  if (!c) {
    c = new SSMClient({ region: r });
    clients.set(r, c);
  }
  return c;
}

function sayOnce(name: string, from: 'parameter' | 'secret'): void {
  const k = `${name}\n${from}`;
  if (said.has(k)) return;
  said.add(k);
  console.log(JSON.stringify({ event: 'stored-secret-source', parameter: name, from }));
}

/** The parameter's decrypted value, or undefined when it is not named or not made yet. */
export async function readParameter(
  name: string | undefined,
  region?: string,
): Promise<string | undefined> {
  if (!name) return undefined;
  try {
    const r = await client(region).send(
      new GetParameterCommand({ Name: name, WithDecryption: true }),
    );
    const value = r.Parameter?.Value;
    sayOnce(name, value === undefined ? 'secret' : 'parameter');
    return value;
  } catch (e) {
    if (e instanceof ParameterNotFound || (e as { name?: string })?.name === 'ParameterNotFound') {
      sayOnce(name, 'secret');
      return undefined;
    }
    throw e;
  }
}

/** Overwrite a parameter the server itself keeps up to date (Stripe's webhook secret). */
export async function writeParameter(name: string, value: string, region?: string): Promise<void> {
  await client(region).send(
    new PutParameterCommand({ Name: name, Value: value, Type: 'SecureString', Overwrite: true }),
  );
}

/** For tests: forget the clients and what has been said. */
export function resetStoredSecretsForTests(): void {
  clients.clear();
  said.clear();
}

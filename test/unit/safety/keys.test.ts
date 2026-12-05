/**
 * The write-only half of the safety key.
 *
 * What is asserted here is the property the whole design leans on: what the
 * server holds lets it WRITE and nothing else, and a row that has been
 * tampered with in the database does not decrypt quietly into something else.
 * Since v2 the key is a post-quantum hybrid (X25519 + ML-KEM-768); v1 keys and
 * the rows sealed to them must keep working until those rows expire.
 */
import { describe, expect, it } from 'vitest';
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import {
  fingerprintOf,
  generateSafetyKeypair,
  isPostQuantum,
  open,
  privateKeyFromRaw,
  publicKeyFromPem,
  seal,
  zeroize,
} from '../../../src/safety/keys.js';

const key = generateSafetyKeypair();
const pub = publicKeyFromPem(key.publicPem);
const priv = privateKeyFromRaw(key.privateRaw);

const legacy = generateSafetyKeypair({ postQuantum: false });
const legacyPub = publicKeyFromPem(legacy.publicPem);
const legacyPriv = privateKeyFromRaw(legacy.privateRaw);

const bend = (b: Buffer, i: number) => {
  const c = Buffer.from(b);
  c[i] = c[i]! ^ 0x01;
  return c;
};

describe('a keypair the ceremony can carry', () => {
  it('is a hybrid of X25519 and ML-KEM-768 by default, and the half people carry is 96 bytes', () => {
    expect(pub.x25519.asymmetricKeyType).toBe('x25519');
    expect(pub.mlkem?.asymmetricKeyType).toBe('ml-kem-768');
    expect(isPostQuantum(pub)).toBe(true);
    expect(isPostQuantum(priv)).toBe(true);
    expect(key.privateRaw.length).toBe(96);
    expect(key.publicPem.match(/BEGIN PUBLIC KEY/g)).toHaveLength(2);
    expect(key.publicPem).not.toContain('PRIVATE');
  });

  it('can still make a v1 key, which is X25519 alone and 32 bytes', () => {
    expect(legacyPub.x25519.asymmetricKeyType).toBe('x25519');
    expect(legacyPub.mlkem).toBeUndefined();
    expect(isPostQuantum(legacyPub)).toBe(false);
    expect(legacy.privateRaw.length).toBe(32);
    expect(legacy.publicPem.match(/BEGIN PUBLIC KEY/g)).toHaveLength(1);
  });

  it('names itself the same way from either half', () => {
    for (const [k, p, s] of [
      [key, pub, priv],
      [legacy, legacyPub, legacyPriv],
    ] as const) {
      expect(fingerprintOf(s)).toBe(k.fingerprint);
      expect(fingerprintOf(p)).toBe(k.fingerprint);
      expect(k.fingerprint).toMatch(/^([0-9a-f]{2}:){7}[0-9a-f]{2}$/);
    }
    expect(fingerprintOf(publicKeyFromPem(generateSafetyKeypair().publicPem))).not.toBe(
      key.fingerprint,
    );
  });

  it("keeps a v1 key's fingerprint exactly as it was, so shares already handed out still name it", () => {
    const der = createPublicKey(legacy.publicPem).export({ type: 'spki', format: 'der' });
    const hex = createHash('sha256').update(der).digest('hex').slice(0, 16);
    expect(legacy.fingerprint).toBe(hex.match(/.{2}/g)!.join(':'));
  });

  it('accepts the v1 public half as bare base64 DER, as before', () => {
    const der = createPublicKey(legacy.publicPem).export({ type: 'spki', format: 'der' });
    expect(fingerprintOf(publicKeyFromPem(der.toString('base64')))).toBe(legacy.fingerprint);
  });

  it('refuses a public key of the wrong kind rather than half-working', () => {
    const ed = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
    expect(() => publicKeyFromPem(ed.toString())).toThrow(/expected x25519/);
    expect(() => publicKeyFromPem('nonsense')).toThrow();
    // Second key present but not ML-KEM-768.
    const x2 = generateSafetyKeypair({ postQuantum: false }).publicPem;
    expect(() => publicKeyFromPem(legacy.publicPem + x2)).toThrow(/expected ml-kem-768/);
    expect(() => publicKeyFromPem(legacy.publicPem + ed.toString())).toThrow(/expected ml-kem-768/);
    // ML-KEM first, X25519 second: the order is part of the format.
    const [xBlock, mBlock] = key.publicPem.match(/-----BEGIN[\s\S]+?-----END PUBLIC KEY-----\n?/g)!;
    expect(() => publicKeyFromPem(mBlock! + xBlock!)).toThrow(/expected x25519/);
    expect(() => publicKeyFromPem(key.publicPem + x2)).toThrow(/expected 1 or 2/);
    expect(() => privateKeyFromRaw(new Uint8Array(31))).toThrow(/expected 32 \(v1\) or 96 \(v2\)/);
    expect(() => privateKeyFromRaw(new Uint8Array(64))).toThrow(/expected 32/);
  });
});

describe('sealing', () => {
  const body = Buffer.from('the words somebody wrote to somebody else');

  it('round trips, and only under the private half', () => {
    const sealed = seal(pub, body);
    expect(open(priv, sealed).toString()).toBe(body.toString());
    const stranger = generateSafetyKeypair();
    expect(() => open(privateKeyFromRaw(stranger.privateRaw), sealed)).toThrow();
    zeroize(stranger.privateRaw);
  });

  it('needs the ML-KEM half as well as the X25519 half', () => {
    const sealed = seal(pub, body);
    // The right X25519 private key with somebody else's ML-KEM seed opens nothing.
    const mixed = Buffer.concat([
      key.privateRaw.subarray(0, 32),
      generateSafetyKeypair().privateRaw.subarray(32),
    ]);
    expect(() => open(privateKeyFromRaw(mixed), sealed)).toThrow();
    // And the right ML-KEM seed with somebody else's X25519 key opens nothing.
    const mixed2 = Buffer.concat([
      generateSafetyKeypair().privateRaw.subarray(0, 32),
      key.privateRaw.subarray(32),
    ]);
    expect(() => open(privateKeyFromRaw(mixed2), sealed)).toThrow();
    // The X25519 half alone, as a v1 key, is told why rather than failing vaguely.
    expect(() => open(privateKeyFromRaw(key.privateRaw.subarray(0, 32)), sealed)).toThrow(
      /sealed to a post-quantum \(v2\) key/,
    );
  });

  it('gives away nothing about the words', () => {
    const sealed = seal(pub, body);
    expect(sealed.body_enc.toString('binary')).not.toContain('words');
    expect(sealed.wrapped_key.length).toBe(1181);
    expect(sealed.wrapped_key[0]).toBe(0x02);
    expect(sealed.nonce.length).toBe(12);
    // Same words, twice, are two different ciphertexts: the data key, the
    // ephemeral key and the ML-KEM encapsulation are fresh every time.
    const again = seal(pub, body);
    expect(again.body_enc.equals(sealed.body_enc)).toBe(false);
    expect(again.wrapped_key.equals(sealed.wrapped_key)).toBe(false);
  });

  it('will not open a row that was altered in the database', () => {
    const sealed = seal(pub, body);
    expect(() => open(priv, { ...sealed, body_enc: bend(sealed.body_enc, 0) })).toThrow();
    expect(() => open(priv, { ...sealed, nonce: bend(sealed.nonce, 0) })).toThrow();
    // Every part of the wrapped key: the version tag, the ephemeral public,
    // the ML-KEM ciphertext (start and end), the wrap nonce and the key itself.
    for (const i of [0, 1, 32, 33, 600, 1120, 1121, 1140, 1180]) {
      expect(
        () => open(priv, { ...sealed, wrapped_key: bend(sealed.wrapped_key, i) }),
        `byte ${i}`,
      ).toThrow();
    }
    expect(() =>
      open(priv, { ...sealed, wrapped_key: sealed.wrapped_key.subarray(0, 60) }),
    ).toThrow(/expected 92 \(v1\) or 1181 \(v2\)/);
  });

  it('zeroize actually overwrites', () => {
    const b = Buffer.from('secret');
    zeroize(b, undefined, null);
    expect(b.every((x) => x === 0)).toBe(true);
  });
});

describe('v1 keys and rows, for the thirty days after a switch', () => {
  const body = Buffer.from('written before the switch');

  it('a v1 key still seals v1 rows of the old shape', () => {
    const sealed = seal(legacyPub, body);
    expect(sealed.wrapped_key.length).toBe(92);
    expect(open(legacyPriv, sealed).toString()).toBe(body.toString());
  });

  it('a v1 row will not open under a v2 key, and a v2 row will not open under a v1 key', () => {
    expect(() => open(priv, seal(legacyPub, body))).toThrow();
    expect(() => open(legacyPriv, seal(pub, body))).toThrow(/post-quantum/);
  });

  it('will not open a v1 row that was altered in the database', () => {
    const sealed = seal(legacyPub, body);
    expect(() => open(legacyPriv, { ...sealed, wrapped_key: bend(sealed.wrapped_key, 0) })).toThrow();
    expect(() => open(legacyPriv, { ...sealed, wrapped_key: bend(sealed.wrapped_key, 80) })).toThrow();
  });
});

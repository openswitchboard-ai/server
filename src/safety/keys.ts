/**
 * The safety key: write-only encryption for the thirty-day ledger.
 *
 * THE RULE THIS FILE EXISTS TO KEEP. The server can write into the ledger and
 * can never read it back. It holds one thing, the PUBLIC half of the safety
 * key; the private half is split between keyholders and is never on a server,
 * in an image, in an environment variable or in a backup. A machine that is
 * fully compromised gives an attacker the ability to add entries, and nothing
 * else.
 *
 * WHY X25519 AND NOT RSA. The half that gets split and carried by people is
 * small, so a 2-of-3 share is one line a keyholder can print, read back over a
 * phone, or keep on paper in a safe. The RSA alternative splits a
 * three-kilobyte private key into three kilobyte-long blobs nobody can check
 * by eye, takes seconds to generate, and offers a dozen ways to get the
 * padding wrong. Node has X25519 in the standard library, HKDF beside it, and
 * no parameters to choose.
 *
 * WHY ML-KEM-768 BESIDE IT (v2, December 2026). X25519 alone falls to a large
 * enough quantum computer, and a ledger row copied out of a database or a
 * backup today could be opened by one later. A v2 key is a hybrid: an X25519
 * key AND an ML-KEM-768 key (FIPS 203), and the key that wraps each entry is
 * derived from both shared secrets, so reading a row means breaking both. The
 * same construction protects the TLS in front of this server (X25519MLKEM768).
 * ML-KEM keeps its private half as a 64-byte seed, so the secret people split
 * grows from 32 bytes to 96: still one line on a share. Node has ML-KEM in the
 * standard library too (OpenSSL 3.5+), so this is still not a dependency.
 *
 * Both shapes are ordinary sealed-box / ECIES:
 *
 *   per entry:  data key    = 32 random bytes
 *               body_enc    = AES-256-GCM(data key, nonce, body) || tag
 *               ephemeral   = a fresh X25519 keypair, used once
 *
 *   v1 (X25519):
 *               KEK         = HKDF-SHA256(X25519(ephemeral, safety public),
 *                                         salt = both public keys,
 *                                         info = "osb-safety-ledger-v1")
 *               wrapped_key = ephemeral public || nonce || AES-256-GCM(KEK, data key)
 *
 *   v2 (X25519 + ML-KEM-768):
 *               (ss_m, ct)  = ML-KEM-768.Encapsulate(safety ML-KEM public)
 *               KEK         = HKDF-SHA256(ss_m || X25519(ephemeral, safety public),
 *                                         salt = both X25519 publics
 *                                                || SHA-256(ML-KEM public) || SHA-256(ct),
 *                                         info = "osb-safety-ledger-v2")
 *               wrapped_key = 0x02 || ephemeral public || ct || nonce
 *                             || AES-256-GCM(KEK, data key)
 *
 * The server seals with whichever key SAFETY_PUBLIC_KEY holds. Opening reads
 * the shape from the row, so v1 rows written before a switch to a v2 key still
 * open under the old shares until they expire (thirty days).
 *
 * Nothing in the wrapped key or the body can be turned back into words without
 * the private half, which takes two keyholders to reconstitute.
 */
import * as nodeCrypto from 'node:crypto';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto';

const INFO_V1 = Buffer.from('osb-safety-ledger-v1');
const INFO_V2 = Buffer.from('osb-safety-ledger-v2');
/** SPKI wrapper around a raw 32-byte X25519 public key. */
const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
/** PKCS#8 wrapper around a raw 32-byte X25519 private key. */
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

const X25519_RAW = 32;
const MLKEM = 'ml-kem-768';
const MLKEM_SEED = 64;
const MLKEM_CIPHERTEXT = 1088;
/** The private half people split: X25519 alone (v1), or X25519 || ML-KEM seed (v2). */
const PRIVATE_V1 = X25519_RAW;
const PRIVATE_V2 = X25519_RAW + MLKEM_SEED;
const V2_TAG = 0x02;
const WRAP = 12 + 32 + 16; // nonce || wrapped data key || tag
const WRAPPED_V1 = X25519_RAW + WRAP; // 92
const WRAPPED_V2 = 1 + X25519_RAW + MLKEM_CIPHERTEXT + WRAP; // 1181

/**
 * The ML-KEM calls, typed here because the pinned @types/node predates them.
 * They are Node's own (node:crypto, OpenSSL 3.5+); a runtime without them is
 * refused loudly the first time a v2 key is touched, never silently downgraded.
 */
interface MlKem {
  encapsulate(key: KeyObject): { sharedKey: Buffer; ciphertext: Buffer };
  decapsulate(key: KeyObject, ciphertext: Uint8Array): Buffer;
}
function mlkem(): MlKem {
  const c = nodeCrypto as unknown as Partial<MlKem>;
  if (typeof c.encapsulate !== 'function' || typeof c.decapsulate !== 'function') {
    throw new Error(
      `this Node (${process.version}) has no ML-KEM; a v2 safety key needs the runtime in the Dockerfile`,
    );
  }
  return c as MlKem;
}
function exportRaw(key: KeyObject, format: 'raw-seed' | 'raw-public'): Buffer {
  return Buffer.from(key.export({ format } as never) as unknown as Uint8Array);
}

/**
 * Either half of the safety key. `mlkem` is present on a v2 (hybrid) key and
 * absent on a v1 (X25519-only) key; `x25519` is always there.
 */
export interface SafetyKey {
  x25519: KeyObject;
  mlkem?: KeyObject;
}

export interface SafetyKeypair {
  /** What goes to the server, as PEM: one block (v1) or two, X25519 first (v2). */
  publicPem: string;
  /** The 32 (v1) or 96 (v2) bytes that get split. Zero this as soon as the shares are written. */
  privateRaw: Buffer;
  fingerprint: string;
}

/**
 * A fresh safety keypair. Only the ceremony script calls this. Hybrid (v2)
 * unless `postQuantum: false`, which exists so the suite can still prove that
 * v1 keys and rows written before the switch keep working.
 */
export function generateSafetyKeypair(opts: { postQuantum?: boolean } = {}): SafetyKeypair {
  const x = generateKeyPairSync('x25519');
  const pkcs8 = x.privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;
  const xRaw = Buffer.from(pkcs8.subarray(pkcs8.length - X25519_RAW));
  const xPem = x.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  if (opts.postQuantum === false) {
    return { publicPem: xPem, privateRaw: xRaw, fingerprint: fingerprintOf({ x25519: x.publicKey }) };
  }
  mlkem();
  const m = (generateKeyPairSync as unknown as (t: string) => nodeCrypto.KeyPairKeyObjectResult)(
    MLKEM,
  );
  const seed = exportRaw(m.privateKey, 'raw-seed');
  const mPem = m.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateRaw = Buffer.concat([xRaw, seed]);
  xRaw.fill(0);
  seed.fill(0);
  return {
    publicPem: xPem + mPem,
    privateRaw,
    fingerprint: fingerprintOf({ x25519: x.publicKey, mlkem: m.publicKey }),
  };
}

const PEM_BLOCK = /-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/g;

/**
 * Read the public half out of PEM, refusing anything that is not an X25519
 * public key, optionally followed by an ML-KEM-768 public key. A configuration
 * mistake here must be loud at boot, not a ledger that silently keeps nothing.
 */
export function publicKeyFromPem(pem: string): SafetyKey {
  const blocks = pem.match(PEM_BLOCK) ?? [];
  if (blocks.length > 2) throw new Error(`SAFETY_PUBLIC_KEY has ${blocks.length} keys, expected 1 or 2`);
  // A bare value is base64 DER (v1 only). It has to be read as DER: a Buffer
  // handed to createPublicKey on its own is taken for PEM.
  const x25519 = blocks.length
    ? createPublicKey(blocks[0]!)
    : createPublicKey({ key: Buffer.from(pem.trim(), 'base64'), format: 'der', type: 'spki' });
  if (x25519.asymmetricKeyType !== 'x25519') {
    throw new Error(`SAFETY_PUBLIC_KEY is ${x25519.asymmetricKeyType ?? 'unknown'}, expected x25519`);
  }
  if (blocks.length < 2) return { x25519 };
  mlkem();
  let second: KeyObject;
  try {
    second = createPublicKey(blocks[1]!);
  } catch (err) {
    throw new Error(`SAFETY_PUBLIC_KEY's second key does not read: ${(err as Error).message}`);
  }
  if ((second.asymmetricKeyType as string | undefined) !== MLKEM) {
    throw new Error(
      `SAFETY_PUBLIC_KEY's second key is ${second.asymmetricKeyType ?? 'unknown'}, expected ${MLKEM}`,
    );
  }
  return { x25519, mlkem: second };
}

/** The private half, back from the 32 (v1) or 96 (v2) bytes two keyholders reconstructed. */
export function privateKeyFromRaw(raw: Uint8Array): SafetyKey {
  if (raw.length !== PRIVATE_V1 && raw.length !== PRIVATE_V2) {
    throw new Error(
      `safety private key is ${raw.length} bytes, expected ${PRIVATE_V1} (v1) or ${PRIVATE_V2} (v2)`,
    );
  }
  const der = Buffer.concat([PKCS8_PREFIX, Buffer.from(raw.subarray(0, X25519_RAW))]);
  const x25519 = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  der.fill(0);
  if (raw.length === PRIVATE_V1) return { x25519 };
  mlkem();
  const seed = Buffer.from(raw.subarray(X25519_RAW));
  try {
    const m = createPrivateKey({ key: seed, format: 'raw-seed', asymmetricKeyType: MLKEM } as never);
    return { x25519, mlkem: m };
  } finally {
    seed.fill(0);
  }
}

/** Whether a key is the hybrid (v2) kind. */
export function isPostQuantum(key: SafetyKey): boolean {
  return !!key.mlkem;
}

function publicOf(key: KeyObject): KeyObject {
  return key.type === 'private' ? createPublicKey(key) : key;
}

function spkiDer(key: KeyObject): Buffer {
  return publicOf(key).export({ type: 'spki', format: 'der' }) as Buffer;
}

/**
 * A short name for a key, so a keyholder can tell at a glance that their share
 * belongs to the ledger they are being asked to open. SHA-256 over the public
 * key's DER (v2: the X25519 DER then the ML-KEM DER), first eight bytes, in
 * pairs. A v1 key's fingerprint is what it always was, so existing shares
 * still name their key.
 */
export function fingerprintOf(key: SafetyKey): string {
  const h = createHash('sha256').update(spkiDer(key.x25519));
  if (key.mlkem) h.update(spkiDer(key.mlkem));
  const hex = h.digest('hex').slice(0, 16);
  return (hex.match(/.{2}/g) ?? []).join(':');
}

function rawPublic(key: KeyObject): Buffer {
  const der = spkiDer(key);
  return Buffer.from(der.subarray(der.length - X25519_RAW));
}

/** One entry's ciphertext, in the three columns the table keeps it in. */
export interface Sealed {
  /**
   * v1: ephemeral public (32) || wrap nonce (12) || wrapped data key (32) || tag (16).
   * v2: 0x02 || ephemeral public (32) || ML-KEM ciphertext (1088) || the same 60.
   */
  wrapped_key: Buffer;
  /** AES-256-GCM ciphertext of the body, with its tag on the end. */
  body_enc: Buffer;
  /** The body's nonce. Kept in its own column so it is plainly not a secret. */
  nonce: Buffer;
}

function sha256(b: Uint8Array): Buffer {
  return createHash('sha256').update(b).digest();
}

/** The v2 key-encryption key: both shared secrets in, both public keys and the ciphertext bound. */
function kekV2(ssM: Buffer, ssX: Buffer, ephRaw: Buffer, recipientRaw: Buffer, mlkemPublic: KeyObject, ct: Uint8Array): Buffer {
  const ikm = Buffer.concat([ssM, ssX]);
  const salt = Buffer.concat([ephRaw, recipientRaw, sha256(exportRaw(mlkemPublic, 'raw-public')), sha256(ct)]);
  const kek = Buffer.from(hkdfSync('sha256', ikm, salt, INFO_V2, 32));
  ikm.fill(0);
  return kek;
}

/** Encrypt one body to the safety public key. This is the only write path. */
export function seal(publicKey: SafetyKey, body: Buffer): Sealed {
  const dataKey = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', dataKey, nonce);
  const body_enc = Buffer.concat([cipher.update(body), cipher.final(), cipher.getAuthTag()]);

  const eph = generateKeyPairSync('x25519');
  const ephRaw = rawPublic(eph.publicKey);
  const recipientRaw = rawPublic(publicKey.x25519);
  const ssX = diffieHellman({ privateKey: eph.privateKey, publicKey: publicKey.x25519 });

  let kek: Buffer;
  let prefix: Buffer;
  if (publicKey.mlkem) {
    const { sharedKey, ciphertext } = mlkem().encapsulate(publicKey.mlkem);
    kek = kekV2(sharedKey, ssX, ephRaw, recipientRaw, publicKey.mlkem, ciphertext);
    sharedKey.fill(0);
    prefix = Buffer.concat([Buffer.from([V2_TAG]), ephRaw, ciphertext]);
  } else {
    kek = Buffer.from(hkdfSync('sha256', ssX, Buffer.concat([ephRaw, recipientRaw]), INFO_V1, 32));
    prefix = ephRaw;
  }
  const wrapNonce = randomBytes(12);
  const wrap = createCipheriv('aes-256-gcm', kek, wrapNonce);
  const wrapped = Buffer.concat([wrap.update(dataKey), wrap.final(), wrap.getAuthTag()]);

  dataKey.fill(0);
  ssX.fill(0);
  kek.fill(0);
  return { wrapped_key: Buffer.concat([prefix, wrapNonce, wrapped]), body_enc, nonce };
}

/**
 * Decrypt one entry. Reachable only from the export ceremony, holding a
 * private key that two people put back together minutes earlier and that is in
 * memory and nowhere else. The row says which shape it is.
 */
export function open(privateKey: SafetyKey, sealed: Sealed): Buffer {
  const { wrapped_key, body_enc, nonce } = sealed;
  const v2 = wrapped_key.length === WRAPPED_V2 && wrapped_key[0] === V2_TAG;
  if (!v2 && wrapped_key.length !== WRAPPED_V1) {
    throw new Error(
      `wrapped key is ${wrapped_key.length} bytes, expected ${WRAPPED_V1} (v1) or ${WRAPPED_V2} (v2)`,
    );
  }
  if (v2 && !privateKey.mlkem) {
    throw new Error('this entry was sealed to a post-quantum (v2) key; these shares rebuild a v1 key');
  }
  let at = v2 ? 1 : 0;
  const ephRaw = wrapped_key.subarray(at, (at += X25519_RAW));
  const ct = v2 ? wrapped_key.subarray(at, (at += MLKEM_CIPHERTEXT)) : undefined;
  const wrapNonce = wrapped_key.subarray(at, (at += 12));
  const wrapped = wrapped_key.subarray(at);

  const ephPublic = createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, ephRaw]),
    format: 'der',
    type: 'spki',
  });
  const recipientRaw = rawPublic(privateKey.x25519);
  const ssX = diffieHellman({ privateKey: privateKey.x25519, publicKey: ephPublic });
  let kek: Buffer;
  if (v2) {
    const ssM = mlkem().decapsulate(privateKey.mlkem!, ct!);
    kek = kekV2(ssM, ssX, Buffer.from(ephRaw), recipientRaw, publicOf(privateKey.mlkem!), ct!);
    ssM.fill(0);
  } else {
    kek = Buffer.from(hkdfSync('sha256', ssX, Buffer.concat([ephRaw, recipientRaw]), INFO_V1, 32));
  }
  const unwrap = createDecipheriv('aes-256-gcm', kek, wrapNonce);
  unwrap.setAuthTag(wrapped.subarray(wrapped.length - 16));
  const dataKey = Buffer.concat([
    unwrap.update(wrapped.subarray(0, wrapped.length - 16)),
    unwrap.final(),
  ]);

  const decipher = createDecipheriv('aes-256-gcm', dataKey, nonce);
  decipher.setAuthTag(body_enc.subarray(body_enc.length - 16));
  const body = Buffer.concat([
    decipher.update(body_enc.subarray(0, body_enc.length - 16)),
    decipher.final(),
  ]);

  dataKey.fill(0);
  ssX.fill(0);
  kek.fill(0);
  return body;
}

/** Overwrite key material once it is spent. Cheap, and the habit is the point. */
export function zeroize(...buffers: Array<Uint8Array | undefined | null>): void {
  for (const b of buffers) b?.fill(0);
}

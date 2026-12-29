/**
 * JESic Meet - Server-side Password Hashing & Verification Utility
 *
 * Uses Node.js built-in crypto.scrypt (memory-hard KDF) with a unique 16-byte random salt
 * per password and constant-time verification via crypto.timingSafeEqual.
 * Passwords are NEVER stored or returned in plaintext.
 */

import crypto from 'crypto';

const HASH_PREFIX = 'scrypt$v1$';
const SALT_BYTES = 16;
const KEY_LENGTH = 64;
const SCRYPT_OPTIONS: crypto.ScryptOptions = {
  N: 16384,
  r: 8,
  p: 1,
};

/**
 * Checks whether a stored string is already formatted as a scrypt$v1$ hash.
 */
export function isPasswordHashed(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!value.startsWith(HASH_PREFIX)) return false;
  const rest = value.slice(HASH_PREFIX.length);
  const parts = rest.split('$');
  return parts.length === 2 && parts[0].length === SALT_BYTES * 2 && parts[1].length === KEY_LENGTH * 2;
}

/**
 * Hashes a plaintext password asynchronously using crypto.scrypt + random salt.
 * Output format: scrypt$v1$<saltHex>$<derivedKeyHex>
 */
export function hashPassword(plainPassword: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const clean = String(plainPassword).trim();
    if (!clean) {
      return reject(new Error('Password cannot be empty'));
    }
    const salt = crypto.randomBytes(SALT_BYTES).toString('hex');
    crypto.scrypt(clean, salt, KEY_LENGTH, SCRYPT_OPTIONS, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(`${HASH_PREFIX}${salt}$${derivedKey.toString('hex')}`);
    });
  });
}

/**
 * Verifies a plaintext candidate password against a stored value.
 * Supports both scrypt$v1$ hashes and legacy plaintext values (marking needsMigration = true
 * so callers immediately upgrade legacy records on successful login).
 */
export async function verifyPassword(
  candidatePassword: string,
  storedValue: string | null | undefined
): Promise<{ valid: boolean; needsMigration: boolean }> {
  if (typeof candidatePassword !== 'string' || typeof storedValue !== 'string') {
    return { valid: false, needsMigration: false };
  }

  const cleanCandidate = candidatePassword.trim();
  const cleanStored = storedValue.trim();
  if (!cleanCandidate || !cleanStored) {
    return { valid: false, needsMigration: false };
  }

  if (isPasswordHashed(cleanStored)) {
    const rest = cleanStored.slice(HASH_PREFIX.length);
    const [saltHex, keyHex] = rest.split('$');
    const storedKeyBuf = Buffer.from(keyHex, 'hex');

    const derivedKeyBuf = await new Promise<Buffer>((resolve, reject) => {
      crypto.scrypt(cleanCandidate, saltHex, KEY_LENGTH, SCRYPT_OPTIONS, (err, key) => {
        if (err) return reject(err);
        resolve(key);
      });
    });

    if (derivedKeyBuf.length !== storedKeyBuf.length) {
      return { valid: false, needsMigration: false };
    }

    const valid = crypto.timingSafeEqual(derivedKeyBuf, storedKeyBuf);
    return { valid, needsMigration: false };
  }

  // Legacy plaintext fallback (for accounts not yet migrated at boot)
  const candidateBuf = Buffer.from(cleanCandidate, 'utf8');
  const storedBuf = Buffer.from(cleanStored, 'utf8');
  if (candidateBuf.length !== storedBuf.length) {
    return { valid: false, needsMigration: false };
  }
  const valid = crypto.timingSafeEqual(candidateBuf, storedBuf);
  return { valid, needsMigration: valid };
}

/**
 * Generates a cryptographically secure 6-digit numeric OTP code.
 */
export function generateSecureOtpCode(): string {
  return String(crypto.randomInt(100000, 1000000));
}

/**
 * Hashes a password-reset OTP bound to the normalized email address.
 */
export function hashResetOtp(email: string, otpCode: string): string {
  return crypto
    .createHash('sha256')
    .update(`${email.toLowerCase().trim()}:${otpCode.trim()}`)
    .digest('hex');
}

/**
 * Constant-time verification of a password-reset OTP against its stored hash.
 */
export function verifyResetOtpHash(email: string, candidateCode: string, storedHash: string): boolean {
  if (!storedHash || !candidateCode) return false;
  const candidateHash = hashResetOtp(email, candidateCode);
  const a = Buffer.from(candidateHash, 'utf8');
  const b = Buffer.from(storedHash, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

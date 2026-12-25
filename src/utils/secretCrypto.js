const crypto = require('crypto');
const env = require('../config/env');

const ALGORITHM = 'aes-256-gcm';

function deriveAesKey() {
  const material = String(env.smtp?.encryptionKey || env.jwt?.secret || 'academy_default_key');
  return crypto.createHash('sha256').update(material).digest();
}

/**
 * Encrypts a sensitive string using AES-256-GCM before persisting in MongoDB.
 */
function encryptSecret(plainText) {
  const value = String(plainText || '');
  if (!value) {
    return { encrypted: '', iv: '', tag: '' };
  }
  const key = deriveAesKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    encrypted: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
  };
}

/**
 * Decrypts a stored AES-256-GCM secret payload. Returns '' safely if empty or corrupt.
 */
function decryptSecret({ encrypted = '', iv = '', tag = '' } = {}) {
  if (!encrypted || !iv || !tag) {
    return '';
  }
  try {
    const key = deriveAesKey();
    const decipher = crypto.createDecipheriv(
      ALGORITHM,
      key,
      Buffer.from(String(iv), 'base64')
    );
    decipher.setAuthTag(Buffer.from(String(tag), 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(String(encrypted), 'base64')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } catch (_) {
    return '';
  }
}

/**
 * Returns a redacted preview string for admin forms without revealing secrets.
 */
function maskSecret(plainOrPlaceholder) {
  const clean = String(plainOrPlaceholder || '').trim();
  if (!clean) return '';
  if (clean.length <= 4) return '••••';
  return `${'•'.repeat(Math.min(12, clean.length - 4))}${clean.slice(-4)}`;
}

module.exports = {
  encryptSecret,
  decryptSecret,
  maskSecret,
};

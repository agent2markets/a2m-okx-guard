import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as ed from '@noble/ed25519';
import type { Decision, SignedDecision } from '../engine/types.js';

// Ensure synchronous sha512 binding for @noble/ed25519 v2
if (!ed.etc.sha512Sync) {
  ed.etc.sha512Sync = (...messages: Uint8Array[]) => {
    const hash = crypto.createHash('sha512');
    for (const msg of messages) hash.update(msg);
    return new Uint8Array(hash.digest());
  };
}

/**
 * Deterministic canonical JSON serialization with recursively sorted keys.
 * Matches A2M canonical JSON rules for cross-language Ed25519 verification.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',') + '}';
}

export function sha256Hex(input: string | Uint8Array): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export class Ed25519Signer {
  readonly privateKey: Uint8Array;
  readonly publicKey: Uint8Array;
  readonly publicKeyHex: string;
  readonly keyId: string;

  private constructor(privateKey: Uint8Array) {
    this.privateKey = privateKey;
    this.publicKey = ed.getPublicKey(privateKey);
    this.publicKeyHex = Buffer.from(this.publicKey).toString('hex');
    this.keyId = `a2m_ed25519_${sha256Hex(this.publicKey).slice(0, 16)}`;
  }

  static loadOrCreate(keyPath: string): Ed25519Signer {
    const dir = path.dirname(keyPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.existsSync(keyPath)) {
      const hex = fs.readFileSync(keyPath, 'utf8').trim();
      const bytes = Uint8Array.from(Buffer.from(hex, 'hex'));
      if (bytes.length !== 32) {
        throw new Error(`Invalid Ed25519 private key length in ${keyPath}: expected 32 bytes`);
      }
      return new Ed25519Signer(bytes);
    }
    const priv = ed.utils.randomPrivateKey();
    fs.writeFileSync(keyPath, Buffer.from(priv).toString('hex') + '\n', { mode: 0o600 });
    const signer = new Ed25519Signer(priv);
    fs.writeFileSync(`${keyPath}.pub`, signer.publicKeyHex + '\n', { mode: 0o644 });
    return signer;
  }

  static ephemeral(): Ed25519Signer {
    return new Ed25519Signer(ed.utils.randomPrivateKey());
  }

  signDecision(decision: Omit<Decision, 'key_id'>): SignedDecision {
    const fullDecision: Decision = {
      ...decision,
      key_id: this.keyId,
    };
    const payload = new TextEncoder().encode(canonicalJson(fullDecision));
    const sig = ed.sign(payload, this.privateKey);
    return {
      decision: fullDecision,
      signature: Buffer.from(sig).toString('hex'),
      public_key: this.publicKeyHex,
    };
  }
}

export function verifySignedDecision(signed: SignedDecision, expectedPublicKeyHex?: string): boolean {
  try {
    const pubHex = expectedPublicKeyHex ?? signed.public_key;
    if (!pubHex || !signed.signature) return false;
    if (expectedPublicKeyHex && signed.public_key !== expectedPublicKeyHex) return false;
    const payload = new TextEncoder().encode(canonicalJson(signed.decision));
    const sig = Uint8Array.from(Buffer.from(signed.signature, 'hex'));
    const pub = Uint8Array.from(Buffer.from(pubHex, 'hex'));
    return ed.verify(sig, payload, pub);
  } catch {
    return false;
  }
}

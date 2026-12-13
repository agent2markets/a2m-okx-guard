import fs from 'node:fs';
import type { AuditEntry } from '../engine/types.js';
import { GENESIS_HASH } from './audit-log.js';
import { canonicalJson, sha256Hex, verifySignedDecision } from './signer.js';

export interface VerificationResult {
  valid: boolean;
  total_entries: number;
  accepted: number;
  rejected: number;
  pending_approval: number;
  errors: string[];
}

export function verifyAuditLog(filePath: string, expectedPublicKeyHex?: string): VerificationResult {
  if (!fs.existsSync(filePath)) {
    return {
      valid: false,
      total_entries: 0,
      accepted: 0,
      rejected: 0,
      pending_approval: 0,
      errors: [`Audit file not found: ${filePath}`],
    };
  }

  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) {
    return {
      valid: true,
      total_entries: 0,
      accepted: 0,
      rejected: 0,
      pending_approval: 0,
      errors: [],
    };
  }

  const lines = raw.split('\n').filter(Boolean);
  const errors: string[] = [];
  let expectedPrevHash = GENESIS_HASH;
  let accepted = 0;
  let rejected = 0;
  let pending_approval = 0;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    let entry: AuditEntry;
    try {
      entry = JSON.parse(lines[i]) as AuditEntry;
    } catch (err) {
      errors.push(`Line ${lineNum}: invalid JSON (${(err as Error).message})`);
      continue;
    }

    if (entry.seq !== lineNum) {
      errors.push(`Line ${lineNum}: sequence mismatch (got ${entry.seq}, expected ${lineNum})`);
    }
    if (entry.prev_hash !== expectedPrevHash) {
      errors.push(`Line ${lineNum}: broken hash chain (prev_hash does not match prior entry_hash)`);
    }

    const { entry_hash, ...unsignedBody } = entry;
    const recomputedHash = sha256Hex(canonicalJson(unsignedBody));
    if (recomputedHash !== entry_hash) {
      errors.push(`Line ${lineNum}: entry_hash tampered (recomputed ${recomputedHash.slice(0, 12)} != ${entry_hash.slice(0, 12)})`);
    }

    if (!verifySignedDecision(entry.signed_decision, expectedPublicKeyHex)) {
      errors.push(`Line ${lineNum}: invalid Ed25519 signature on decision ${entry.signed_decision?.decision?.decision_id}`);
    }

    const v = entry.signed_decision?.decision?.verdict;
    if (v === 'ACCEPT' || v === 'RESIZE') accepted++;
    else if (v === 'REJECT') rejected++;
    else if (v === 'PENDING_APPROVAL') pending_approval++;

    expectedPrevHash = entry_hash;
  }

  return {
    valid: errors.length === 0,
    total_entries: lines.length,
    accepted,
    rejected,
    pending_approval,
    errors,
  };
}

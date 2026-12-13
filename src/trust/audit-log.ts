import fs from 'node:fs';
import path from 'node:path';
import type { AuditEntry, OrderIntent, SignedDecision, VenueReceipt } from '../engine/types.js';
import { canonicalJson, sha256Hex } from './signer.js';

export const GENESIS_HASH = '0'.repeat(64);

export class AuditLog {
  private readonly filePath: string;
  private seq = 0;
  private lastHash = GENESIS_HASH;

  constructor(filePath: string) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    this.hydrateTail();
  }

  private hydrateTail(): void {
    if (!fs.existsSync(this.filePath)) return;
    const content = fs.readFileSync(this.filePath, 'utf8').trim();
    if (!content) return;
    const lines = content.split('\n').filter(Boolean);
    if (lines.length === 0) return;
    const last = JSON.parse(lines[lines.length - 1]) as AuditEntry;
    this.seq = last.seq;
    this.lastHash = last.entry_hash;
  }

  append(params: {
    intent: OrderIntent;
    snapshot_summary: AuditEntry['snapshot_summary'];
    signed_decision: SignedDecision;
    server_signed_decision?: AuditEntry['server_signed_decision'];
    venue_receipt?: VenueReceipt;
  }): AuditEntry {
    const seq = this.seq + 1;
    const timestamp = new Date().toISOString();
    const prev_hash = this.lastHash;
    const unsignedBody = {
      seq,
      timestamp,
      prev_hash,
      intent: params.intent,
      snapshot_summary: params.snapshot_summary,
      signed_decision: params.signed_decision,
      ...(params.server_signed_decision ? { server_signed_decision: params.server_signed_decision } : {}),
      venue_receipt: params.venue_receipt,
    };
    const entry_hash = sha256Hex(canonicalJson(unsignedBody));
    const entry: AuditEntry = {
      ...unsignedBody,
      entry_hash,
    };
    fs.appendFileSync(this.filePath, JSON.stringify(entry) + '\n', { mode: 0o600 });
    this.seq = seq;
    this.lastHash = entry_hash;
    return entry;
  }
}

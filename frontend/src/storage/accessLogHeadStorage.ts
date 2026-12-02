import AsyncStorage from '@react-native-async-storage/async-storage';

import { resetCorruptKey } from './jsonStore';
import { scopedKey } from './userScope';

import type { ChainHead } from '@/features/Settings/accessChain';
import { reportDiagnostic } from '@/observability/diagnostics';

/**
 * The head of "Who has read your Corpus" this device was last shown (#3886).
 *
 * The third copy of the vault's access log, and the only one nobody else
 * holds: the ``{seq, hash}`` of the last row this device checked, for this
 * account (``scopedKey``) and this vault (``vault``, the server's opaque
 * fingerprint, so a reconnected vault starts a fresh chain). On the next view
 * the device re-hashes the server's answer from it
 * (``features/Settings/accessChain``).
 *
 * Reads fail soft: an unreadable or corrupt value is no head, which costs one
 * check from the start of the log rather than a false warning.
 */

export const ACCESS_LOG_HEAD_KEY = '@adepthood/access_log_head';

const HASH_PATTERN = /^[0-9a-f]{64}$/;

/** The remembered head and the vault it belongs to. */
export interface StoredAccessLogHead {
  readonly vault: string;
  readonly seq: number;
  readonly hash: string;
}

function isStoredHead(value: unknown): value is StoredAccessLogHead {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.vault === 'string' &&
    typeof candidate.seq === 'number' &&
    Number.isInteger(candidate.seq) &&
    candidate.seq >= 0 &&
    typeof candidate.hash === 'string' &&
    HASH_PATTERN.test(candidate.hash)
  );
}

/** The head remembered for this account, with its vault, or ``null`` when none is. */
export async function loadAccessLogHead(): Promise<StoredAccessLogHead | null> {
  const key = scopedKey(ACCESS_LOG_HEAD_KEY);
  let raw: string | null;
  try {
    raw = await AsyncStorage.getItem(key);
  } catch {
    reportDiagnostic('storage_read_failed', { storage: 'access_log_head' });
    return null;
  }
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    await resetCorruptKey(key);
    return null;
  }
  if (!isStoredHead(parsed)) {
    await resetCorruptKey(key);
    return null;
  }
  return parsed;
}

/** Remember ``head`` for ``vault``. Never rejects; a failed write is reported. */
export async function saveAccessLogHead(vault: string, head: ChainHead): Promise<void> {
  const stored: StoredAccessLogHead = { vault, seq: head.seq, hash: head.hash };
  try {
    await AsyncStorage.setItem(scopedKey(ACCESS_LOG_HEAD_KEY), JSON.stringify(stored));
  } catch {
    reportDiagnostic('storage_write_failed', { storage: 'access_log_head' });
  }
}

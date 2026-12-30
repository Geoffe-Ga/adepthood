// The device's copy of an account's last-known depth choices -- the four ring
// flags and the Journal, Prompts and Map screen flags (#4017). The server owns
// the choices; this copy exists only so a cold start can open the shell on the
// screens the person kept, instead of on the all-on defaults (the Journal home)
// until ``GET /depth-preferences`` answers. The store reconciles with that
// answer the moment it arrives.
import AsyncStorage from '@react-native-async-storage/async-storage';

import type { DepthPreferences } from '../api';
import { depthPreferencesSchema } from '../api/schemas';

import { resetCorruptKey } from './jsonStore';
import { getActiveUser, scopedKey } from './userScope';

import { reportDiagnostic } from '@/observability/diagnostics';

/**
 * Namespaced per account. Read and written only while an account is signed in:
 * an anonymous call has no account whose choices it could be, so it neither
 * reads nor writes. ``wipeUserState`` clears the outgoing account's copy on
 * sign-out and on a change of device owner; the namespace is the second door,
 * so a clear that fails still cannot hand one account's shell to another.
 */
const DEPTH_PREFERENCES_KEY_BASE = '@adepthood/depth_preferences';

/** This account's key, resolved at call time; ``null`` while anonymous. */
function cacheKey(): string | null {
  return getActiveUser() === null ? null : scopedKey(DEPTH_PREFERENCES_KEY_BASE);
}

/**
 * Remember the account's confirmed choices. Never rejects: the caller fires and
 * forgets, and a failed write only means the next cold start opens on the
 * defaults until the server answers, as it did before this cache existed.
 */
export async function saveCachedDepthPreferences(prefs: DepthPreferences): Promise<void> {
  const key = cacheKey();
  if (key === null) return;
  try {
    await AsyncStorage.setItem(key, JSON.stringify(prefs));
  } catch {
    reportDiagnostic('storage_write_failed', { storage: 'depth_preferences' });
  }
}

/**
 * The account's last-known choices, or ``null`` when none are held. A failed
 * read keeps the stored copy for a later launch; a corrupt or incomplete copy
 * is dropped rather than half-trusted, since a guessed flag could hide a screen.
 */
export async function loadCachedDepthPreferences(): Promise<DepthPreferences | null> {
  const key = cacheKey();
  if (key === null) return null;
  let raw: string | null;
  try {
    raw = await AsyncStorage.getItem(key);
  } catch {
    reportDiagnostic('storage_read_failed', { storage: 'depth_preferences' });
    return null;
  }
  if (raw === null) return null;
  return parseOrHeal(key, raw);
}

async function parseOrHeal(key: string, raw: string): Promise<DepthPreferences | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    await resetCorruptKey(key);
    return null;
  }
  const result = depthPreferencesSchema.safeParse(parsed);
  if (!result.success) {
    await resetCorruptKey(key);
    return null;
  }
  return result.data;
}

/** Forget the signed-in account's copy: from ``wipeUserState``. */
export async function clearCachedDepthPreferences(): Promise<void> {
  const key = cacheKey();
  if (key === null) return;
  await AsyncStorage.removeItem(key);
}

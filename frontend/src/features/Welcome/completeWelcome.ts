/**
 * What finishing the welcome does (#4017): the chooser's six screen choices are
 * saved to the account first, so the shell that replaces the welcome opens on
 * the screens the person kept, and only then is the welcome marked seen. Skip
 * hands over ``null`` and writes no choices -- the server's all-on defaults
 * stand. A failed save still closes the welcome: the same switches live in
 * Settings, which the closing step named.
 */
import type { ScreenFlags } from '@/features/Depth/screens';
import { update } from '@/store/useDepthPreferencesStore';

export async function completeWelcome(
  choices: ScreenFlags | null,
  token: string | undefined,
  markSeen: () => void,
): Promise<void> {
  if (choices) {
    try {
      await update(choices, token);
    } catch {
      // The store already leaves its flags untouched on failure; never trap the
      // person in the welcome because a save did not land.
    }
  }
  markSeen();
}

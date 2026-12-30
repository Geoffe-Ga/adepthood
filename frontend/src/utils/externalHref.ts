/**
 * Where one of the app's own links may leave the app to.
 *
 * ``https:`` and ``mailto:`` and nothing else. On the web the address becomes a
 * real ``<a href>``, which the browser follows without asking
 * ``openExternalUrl`` first, so it is checked before it is drawn. (A link a
 * writer put in an entry has its own list, in ``entryLink``.)
 */
import { Linking } from 'react-native';

import { httpsLinkOrNull } from './httpsLink';
import { openExternalUrl } from './openExternalUrl';

const MAILTO_PREFIX = 'mailto:';

/** Bare copy for the log; the address itself is deliberately not echoed. */
const FAILED_MESSAGE = 'openExternalHref could not hand the address to the platform';

/** Whether ``href`` opens a mail composer rather than a page. */
export function isMailHref(href: string): boolean {
  return href.startsWith(MAILTO_PREFIX);
}

/** The address a link may point at, or ``null`` when there is nothing safe to open. */
export function externalHrefOrNull(href: string): string | null {
  const trimmed = href.trim();
  if (!isMailHref(trimmed)) return httpsLinkOrNull(trimmed);
  return trimmed.length > MAILTO_PREFIX.length ? trimmed : null;
}

/**
 * Hand an address to the platform: a mail address to the mail app, anything
 * else to ``openExternalUrl``, which is ``https:`` only and is the one to call
 * when a page is all the address can be. Never rejects, so a press can fire and
 * forget it.
 */
export async function openExternalHref(href: string): Promise<void> {
  try {
    if (isMailHref(href)) await Linking.openURL(href);
    else await openExternalUrl(href);
  } catch {
    // Dropped, not logged: the platform's error quotes the address.
    console.warn(FAILED_MESSAGE);
  }
}

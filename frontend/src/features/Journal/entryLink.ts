/**
 * Following a link a writer put in an entry.
 *
 * The address is text someone typed or pasted, so it is checked against the
 * dialect's scheme list again at the press, not only when the entry was parsed:
 * the platform is never handed anything but ``http:``, ``https:`` or
 * ``mailto:``. (The app's own links go through ``AppLink``, which allows no
 * ``http:``.)
 */
import { Linking, type GestureResponderEvent, type TextProps } from 'react-native';

import { isLinkHref, linkDestination } from './journalMarkdown';

import { webAnchor } from '@/components/webAria';

/** Fixed copy for the log: an entry is private, and so are the addresses in it. */
const FAILED_MESSAGE = 'Could not open a link from a journal entry';

/** Open an entry's link in the system browser, or in a new tab on web. */
export async function openEntryLink(href: string): Promise<void> {
  if (!isLinkHref(href)) return;
  try {
    await Linking.openURL(href);
  } catch {
    // Dropped, not logged: the platform's error quotes the address.
    console.warn(FAILED_MESSAGE);
  }
}

/**
 * What makes a run of text a link: its role, a hint naming where it really
 * goes, and a press that opens it and goes no further -- not to the passage or
 * page around it, nor to the browser's own navigation away from the entry.
 */
export function entryLinkProps(href: string): TextProps {
  return {
    ...webAnchor<TextProps>(href),
    accessibilityRole: 'link',
    accessibilityHint: `Opens ${linkDestination(href)}`,
    onPress: (event?: GestureResponderEvent) => {
      event?.stopPropagation();
      event?.preventDefault();
      void openEntryLink(href);
    },
  };
}

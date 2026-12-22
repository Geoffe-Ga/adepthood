/**
 * Following a link a writer put in an entry.
 *
 * The address is text someone typed or pasted, so it is checked against the
 * dialect's scheme list again at the press, not only when the entry was parsed:
 * the platform is never handed anything but ``http:``, ``https:`` or
 * ``mailto:``. (``openExternalUrl`` is for the app's own addresses, all
 * ``https``.)
 */
import { Linking, Platform, type GestureResponderEvent, type TextProps } from 'react-native';

import { isLinkHref, linkDestination } from './journalMarkdown';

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
 * The props react-native-web renders as a real ``<a>``, absent from RN's
 * TextProps. The attributes are for the browser's own ways of following it (a
 * middle click, "open in new tab"): the site learns nothing of the entry's page.
 */
function webAnchor(href: string): TextProps {
  if (Platform.OS !== 'web') return {};
  return { href, hrefAttrs: { rel: 'noopener noreferrer', target: '_blank' } } as TextProps;
}

/**
 * What makes a run of text a link: its role, a hint naming where it really
 * goes, and a press that opens it and goes no further -- not to the passage or
 * page around it, nor to the browser's own navigation away from the entry.
 */
export function entryLinkProps(href: string): TextProps {
  return {
    ...webAnchor(href),
    accessibilityRole: 'link',
    accessibilityHint: `Opens ${linkDestination(href)}`,
    onPress: (event?: GestureResponderEvent) => {
      event?.stopPropagation();
      event?.preventDefault();
      void openEntryLink(href);
    },
  };
}

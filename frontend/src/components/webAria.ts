import type { KeyboardEvent } from 'react';
import { Platform } from 'react-native';

import { isMailHref } from '@/utils/externalHref';

/**
 * `aria-describedby` for react-native-web, which forwards it to the DOM.
 *
 * React Native's own prop types have no describedby, and on native it would be
 * inert -- native screen readers take the description from `accessibilityHint`,
 * which react-native-web drops. So it is attached on the web only, and typed
 * through a narrowing cast the same way `writingFieldFocus` attaches its
 * web-only CSS. Pass several ids space-separated, as the attribute takes them.
 */
export function webDescribedBy<P>(ids: string | undefined): Partial<P> {
  if (Platform.OS !== 'web' || ids === undefined || ids === '') return {};
  return { 'aria-describedby': ids } as unknown as Partial<P>;
}

/**
 * The radio state react-native-web cannot read from `accessibilityState`,
 * which it does not translate into aria-* attributes. Web only: on native the
 * state already travels in `accessibilityState`, where `selected` (not
 * `checked`) is this codebase's radio convention.
 */
export function webRadioState<P>(checked: boolean, disabled: boolean): Partial<P> {
  if (Platform.OS !== 'web') return {};
  return { 'aria-checked': checked, 'aria-disabled': disabled } as unknown as Partial<P>;
}

/**
 * A toggle button's on/off state for react-native-web, which drops
 * `accessibilityState`. `aria-pressed` is the ARIA for a toggle button
 * (`aria-selected` is not valid on role=button). Web only, as above.
 */
export function webPressedState<P>(pressed: boolean): Partial<P> {
  if (Platform.OS !== 'web') return {};
  return { 'aria-pressed': pressed } as unknown as Partial<P>;
}

/**
 * A checkbox's state for react-native-web, which drops `accessibilityState`
 * and so would read every box unticked (#2971). `aria-checked` is the ARIA for
 * role=checkbox; a checkbox never carries `aria-selected`. Web only, as above:
 * on native `accessibilityState.checked` already carries it.
 */
export function webCheckedState<P>(checked: boolean, disabled: boolean): Partial<P> {
  if (Platform.OS !== 'web') return {};
  return { 'aria-checked': checked, 'aria-disabled': disabled } as unknown as Partial<P>;
}

/**
 * A plain control's disabled state for react-native-web, which drops
 * `accessibilityState.disabled`. Web only, as above.
 */
export function webDisabledState<P>(disabled: boolean): Partial<P> {
  if (Platform.OS !== 'web') return {};
  return { 'aria-disabled': disabled } as unknown as Partial<P>;
}

/** The current item in a navigation set; valid for command buttons as well as links. */
export function webCurrentState<P>(current: boolean): Partial<P> {
  if (Platform.OS !== 'web') return {};
  return { 'aria-current': current ? 'true' : undefined } as unknown as Partial<P>;
}

/** React Native Web's press responder handles Space only for button roles.
 * Capture it for radio options before it can scroll the surrounding page. */
export function webRadioSpace<P>(disabled: boolean, activate: () => void): Partial<P> {
  if (Platform.OS !== 'web') return {};
  return {
    onKeyDownCapture: (event: KeyboardEvent<HTMLElement>) => {
      if (event.key !== ' ' && event.key !== 'Spacebar') return;
      event.preventDefault();
      event.stopPropagation();
      if (!disabled && !event.repeat) activate();
    },
  } as unknown as Partial<P>;
}

/** What follows a focused link. A browser's own links answer Enter; Space joins it (#3477). */
const LINK_KEYS = new Set(['Enter', ' ', 'Spacebar']);

/**
 * The keys that follow an in-app link, for react-native-web. It gives anything
 * with the link role a tab stop but leaves Enter to the browser's native
 * activation, and a `div` or `span` dressed as a link has none (#3477).
 *
 * The key becomes a click on the same element, so it takes the path a pointer
 * does. A key pressed on something focusable inside the link is that thing's.
 */
export function webLinkKeys<P>(): Partial<P> {
  if (Platform.OS !== 'web') return {};
  return {
    onKeyDownCapture: (event: KeyboardEvent<HTMLElement>) => {
      if (!LINK_KEYS.has(event.key) || event.target !== event.currentTarget) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) event.currentTarget.click();
    },
  } as unknown as Partial<P>;
}

/**
 * What makes react-native-web render an element as a real `<a href>`, which
 * the browser itself follows by click, by Enter, and by "open in new tab". A
 * page opens in its own tab and learns nothing of this one; a mail address has
 * no page to open a tab for. Callers check the address first.
 */
export function webAnchor<P>(href: string): Partial<P> {
  if (Platform.OS !== 'web') return {};
  const newTab = { hrefAttrs: { rel: 'noopener noreferrer', target: '_blank' } };
  return { href, ...(isMailHref(href) ? {} : newTab) } as unknown as Partial<P>;
}

/**
 * Fills a link the writer has just made with the address on their clipboard.
 *
 * Web only, and only where the browser can say beforehand that a read will not
 * interrupt on every press: where it cannot (Safari and Firefox put up a Paste
 * bubble each time), the link simply waits for its address to be typed. The
 * link itself never waits for the clipboard. It is written first, and filled
 * afterwards if the writer has not moved on. What is read is used only when it
 * is a web or mail address, and is otherwise dropped unseen.
 */
import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { Platform } from 'react-native';

import { isLinkHref } from './journalMarkdown';
import type { MarkdownCommand } from './markdownCommands';
import type { MarkdownEdit, MarkdownSelection } from './markdownEditing';
import { awaitsLinkHref, fillLinkHref } from './markdownLinkToggle';

/** The parts of the browser's navigator this reads; any may be missing. */
interface ClipboardNavigator {
  clipboard?: { readText?: () => Promise<string> };
  permissions?: { query: (descriptor: { name: string }) => Promise<{ state: string }> };
}

/** The address on the clipboard, or null for anything else, any refusal and any failure. */
export async function clipboardHref(): Promise<string | null> {
  if (Platform.OS !== 'web') return null;
  const { navigator } = globalThis as { navigator?: ClipboardNavigator };
  const { clipboard, permissions } = navigator ?? {};
  if (typeof clipboard?.readText !== 'function' || permissions == null) return null;
  try {
    const { state } = await permissions.query({ name: 'clipboard-read' });
    if (state === 'denied') return null;
    const text = (await clipboard.readText()).trim();
    return isLinkHref(text) ? text : null;
  } catch {
    // The writer said no, or the browser does not know the permission: the
    // address is theirs to type, and there is nothing to tell them.
    return null;
  }
}

/** What the field holds now, for a read that finishes later. */
interface CurrentField {
  body: string;
  applyEdit: (edit: MarkdownEdit) => void;
}

/**
 * Apply a command's edit to the field and, when it left an empty link at the
 * caret, fill that link from the clipboard.
 */
export function useClipboardHref(
  body: string,
  applyEdit: (edit: MarkdownEdit) => void,
  selectionRef: RefObject<MarkdownSelection>,
) {
  const fieldRef = useRef<CurrentField | null>(null);
  useEffect(() => {
    fieldRef.current = { body, applyEdit };
    return () => {
      fieldRef.current = null;
    };
  }, [applyEdit, body]);

  const fill = useCallback(
    async (text: string, caret: number) => {
      const href = await clipboardHref();
      const field = fieldRef.current;
      const { start, end } = selectionRef.current;
      // Typed on, moved the caret, or left the page: the link is no longer waiting.
      if (href == null || field?.body !== text || start !== caret || end !== caret) return;
      const filled = fillLinkHref(text, caret, href);
      if (filled != null) field.applyEdit(filled);
    },
    [selectionRef],
  );

  return useCallback(
    (command: MarkdownCommand, edit: MarkdownEdit) => {
      applyEdit(edit);
      const caret = edit.selection?.start;
      if (command === 'link' && caret != null && awaitsLinkHref(edit.text, caret)) {
        void fill(edit.text, caret);
      }
    },
    [applyEdit, fill],
  );
}

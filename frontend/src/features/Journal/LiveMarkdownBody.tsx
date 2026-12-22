/**
 * The journal's body field: a plain multiline ``TextInput`` whose value is
 * always the exact stored source, plus the Markdown editing conveniences
 * layered over it.
 *
 * On web a styled mirror (``LiveMarkdownMirror``) is drawn in register behind the field
 * and the field's own glyphs go transparent, so the writer sees their Markdown
 * rendered while the textarea keeps the caret, selection, undo, paste and the
 * screen reader. The value is never a display copy: #2891's quote anchors read
 * the textarea selection straight through ``utf16ToSource``.
 */
import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  TextInput,
  View,
  useWindowDimensions,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
  type TextInputSelectionChangeEventData,
} from 'react-native';

import { editorPrimaryModifier } from './editorPrimaryModifier';
import styles from './JournalEntry.styles';
import { utf16ToSource, type SourceSelection } from './journalMarkdown';
import LiveMarkdownMirror from './LiveMarkdownMirror';
import liveStyles, { LIVE_FIELD_WEB_STYLE, LIVE_TAB_STYLE } from './LiveMarkdownStyles';
import {
  applyMarkdownCommand,
  keyCommand,
  markdownCommandState,
  type MarkdownCommand,
  type MarkdownKeyEvent,
} from './markdownCommands';
import {
  reconcileBodyChange,
  type FieldKey,
  type MarkdownEdit,
  type MarkdownSelection,
} from './markdownEditing';
import MarkdownFormatToolbar from './MarkdownFormatToolbar';
import { useClipboardHref } from './useClipboardHref';
import { useGrowingFieldHeight } from './useGrowingFieldHeight';
import { useLiveMirrorEnabled } from './useLiveMirrorEnabled';
import { useWebSelectionListener } from './webSelectionListener';
import { applyEditToTextarea } from './webTextareaEdit';

import { colors, writingField, writingFieldFocus } from '@/design/tokens';

type SelectionChangeEvent = NativeSyntheticEvent<TextInputSelectionChangeEventData>;

/** Give the blank writing page most of the viewport before prose begins to grow it. */
const BODY_VIEWPORT_FRACTION = 0.6;
const BODY_MIN_HEIGHT = 320;

export interface LiveMarkdownBodyProps {
  body: string;
  onChangeBody: (_next: string) => void;
  /**
   * Reflection mode: every caret the field reports (UTF-16), from its own
   * selection event, the document ``selectionchange`` a handle drag fires on
   * iOS web, or an edit that moves it, so a folded quote lands at the cursor.
   */
  onBodySelectionChange?: (_selection: MarkdownSelection) => void;
  bodyPlaceholder: string;
  inputRef: React.RefObject<TextInput | null>;
}

/**
 * The field's last reported selection (UTF-16), as a ref for handlers that
 * must read it synchronously and as state for what is drawn around it.
 */
function useTrackedCaret(body: string) {
  const [caret, setCaret] = useState<MarkdownSelection>({ start: body.length, end: body.length });
  const nativeSelectionRef = useRef<MarkdownSelection>({ start: body.length, end: body.length });
  const trackCaret = useCallback((next: MarkdownSelection) => {
    nativeSelectionRef.current = next;
    setCaret((current) =>
      current.start === next.start && current.end === next.end ? current : next,
    );
  }, []);
  return { caret, nativeSelectionRef, trackCaret };
}

/**
 * The tracked caret, with every position it learns of -- the field's own
 * selection event, the document ``selectionchange``, an edit that moves it --
 * also handed to ``onBodySelectionChange``: that is the caret a folded quote
 * must land at.
 */
function useReportedCaret(
  body: string,
  onBodySelectionChange: LiveMarkdownBodyProps['onBodySelectionChange'],
) {
  const { caret, nativeSelectionRef, trackCaret: trackOwnCaret } = useTrackedCaret(body);
  const trackCaret = useCallback(
    (next: MarkdownSelection) => {
      trackOwnCaret(next);
      onBodySelectionChange?.({ start: next.start, end: next.end });
    },
    [onBodySelectionChange, trackOwnCaret],
  );
  return { caret, nativeSelectionRef, trackCaret, trackOwnCaret };
}

/**
 * Apply a command's edit through the browser, so native undo records it, and
 * fall back to ``commit`` (a controlled value) where that is unavailable.
 */
function useApplyEdit(
  inputRef: LiveMarkdownBodyProps['inputRef'],
  applyingCommandRef: React.MutableRefObject<boolean>,
  commit: (edit: MarkdownEdit) => void,
  trackCaret: (next: MarkdownSelection) => void,
) {
  return useCallback(
    (edit: MarkdownEdit) => {
      applyingCommandRef.current = true;
      let applied = false;
      try {
        applied = applyEditToTextarea(inputRef.current, edit);
      } finally {
        applyingCommandRef.current = false;
      }
      if (!applied) commit(edit);
      else if (edit.selection) trackCaret(edit.selection);
    },
    [applyingCommandRef, commit, inputRef, trackCaret],
  );
}

/**
 * The key the field reported last, read once: a forward Delete can leave the
 * same text Backspace would, and must never be rewritten as one; and Return
 * with Shift held opens a continuation line in a list item, not a new item.
 */
function useLastKey() {
  const lastKeyRef = useRef<FieldKey | undefined>(undefined);
  const takeLastKey = useCallback(() => {
    const key = lastKeyRef.current;
    lastKeyRef.current = undefined;
    return key;
  }, []);
  return { lastKeyRef, takeLastKey };
}

/**
 * Transform Return and Backspace at the native caret and briefly control the
 * adjusted selection. The caret is also kept as state, in UTF-16 as the field reports
 * it, for what is drawn around it.
 */
function useMarkdownBodyBindings(
  body: string,
  onChangeBody: LiveMarkdownBodyProps['onChangeBody'],
  onBodySelectionChange: LiveMarkdownBodyProps['onBodySelectionChange'],
  inputRef: LiveMarkdownBodyProps['inputRef'],
) {
  const [selection, setSelection] = useState<MarkdownSelection>();
  const { caret, nativeSelectionRef, trackCaret, trackOwnCaret } = useReportedCaret(
    body,
    onBodySelectionChange,
  );
  // True while a command is being applied through the browser: the input
  // event it fires is the command's own text and must pass through verbatim.
  const applyingCommandRef = useRef(false);
  const { lastKeyRef, takeLastKey } = useLastKey();
  /** Hand the body a new value, briefly controlling the caret when the edit moves it. */
  const commit = useCallback(
    (edit: MarkdownEdit) => {
      if (edit.selection) trackCaret(edit.selection);
      setSelection(edit.selection);
      onChangeBody(edit.text);
    },
    [onChangeBody, trackCaret],
  );
  const changeBody = useCallback(
    (next: string) =>
      commit(
        applyingCommandRef.current
          ? { text: next }
          : reconcileBodyChange(body, next, nativeSelectionRef.current, takeLastKey()),
      ),
    [body, commit, nativeSelectionRef, takeLastKey],
  );
  const changeSelection = useCallback(
    (event: SelectionChangeEvent) => {
      trackCaret(event.nativeEvent.selection);
      setSelection(undefined);
    },
    [trackCaret],
  );
  const applyEdit = useApplyEdit(inputRef, applyingCommandRef, commit, trackCaret);
  return {
    selection,
    caret,
    nativeSelectionRef,
    lastKeyRef,
    trackCaret,
    trackOwnCaret,
    changeBody,
    changeSelection,
    applyEdit,
  };
}

/** The field's bindings, with the edit a command makes: applied, then offered the clipboard. */
function useCommandBindings(...args: Parameters<typeof useMarkdownBodyBindings>) {
  const bindings = useMarkdownBodyBindings(...args);
  const { applyEdit, nativeSelectionRef } = bindings;
  const applyCommandEdit = useClipboardHref(args[0], applyEdit, nativeSelectionRef);
  return { ...bindings, applyCommandEdit };
}

type BodyBindings = ReturnType<typeof useCommandBindings>;

/** The key a TextInput reports, with the modifiers react-native-web passes through on web. */
type BodyKeyPressEvent = NativeSyntheticEvent<TextInputKeyPressEventData & MarkdownKeyEvent>;

/**
 * Keyboard commands on the body field. Being the field's own handler, it only
 * ever sees keys pressed while the body is focused; a key that is not an
 * editor command, or a command that does not apply here (``pass``), is left to
 * the browser untouched.
 */
function useMarkdownKeyCommands(body: string, bindings: BodyBindings) {
  const { applyCommandEdit, nativeSelectionRef, lastKeyRef } = bindings;
  const primary = useMemo(editorPrimaryModifier, []);
  return useCallback(
    (event: BodyKeyPressEvent) => {
      // Native reports the key alone; ``shiftKey`` is then absent and Return is plain Return.
      lastKeyRef.current = { key: event.nativeEvent.key, shiftKey: event.nativeEvent.shiftKey };
      const command = keyCommand(event.nativeEvent, primary);
      if (command == null) return;
      const result = applyMarkdownCommand(body, nativeSelectionRef.current, command);
      if (result.kind === 'pass') return;
      event.preventDefault();
      if (result.kind === 'edit') applyCommandEdit(command, result.edit);
    },
    [applyCommandEdit, body, lastKeyRef, nativeSelectionRef, primary],
  );
}

/**
 * The toolbar's view of the field: what is in force at the selection, and a
 * press handler that runs the same command the keyboard would. The field is
 * focused first, because the browser applies an edit only to the focused
 * element and a press has just moved focus to the button.
 */
function useToolbarCommands(
  body: string,
  bindings: BodyBindings,
  inputRef: LiveMarkdownBodyProps['inputRef'],
) {
  const { applyCommandEdit, nativeSelectionRef, caret } = bindings;
  const toolbarState = useMemo(() => markdownCommandState(body, caret), [body, caret]);
  const runCommand = useCallback(
    (command: MarkdownCommand) => {
      inputRef.current?.focus();
      const result = applyMarkdownCommand(body, nativeSelectionRef.current, command);
      if (result.kind === 'edit') applyCommandEdit(command, result.edit);
    },
    [applyCommandEdit, body, inputRef, nativeSelectionRef],
  );
  return { toolbarState, runCommand };
}

/**
 * The field's caret in SOURCE positions, for what is drawn around it.
 *
 * iOS Safari fires no ``select`` event for selection-handle drags, so on web
 * the textarea's own selection is also read on the document's
 * ``selectionchange``.
 */
function useSourceCaret(
  body: string,
  markdown: BodyBindings,
  inputRef: React.RefObject<TextInput | null>,
): SourceSelection {
  const { trackCaret, trackOwnCaret } = markdown;
  // The document event also fires when the writer clicks away (a quote in the
  // Sources panel, say); the unfocused field's selection is then not where they
  // left off, so only a focused field's selection is reported onwards.
  const emitWebSelection = useCallback(
    (start: number, end: number) =>
      inputRef.current?.isFocused() === true
        ? trackCaret({ start, end })
        : trackOwnCaret({ start, end }),
    [inputRef, trackCaret, trackOwnCaret],
  );
  useWebSelectionListener(inputRef, emitWebSelection);
  return {
    start: utf16ToSource(body, markdown.caret.start),
    end: utf16ToSource(body, markdown.caret.end),
  };
}

/**
 * The prose field starts generous and grows into the page-level scroll surface;
 * its formatting toolbar leads the body, below the page's exit row (#3250).
 */
export default function LiveMarkdownBody({
  body,
  onChangeBody,
  onBodySelectionChange,
  bodyPlaceholder,
  inputRef,
}: LiveMarkdownBodyProps) {
  const viewportHeight = useWindowDimensions().height;
  const minimumBodyHeight = Math.max(BODY_MIN_HEIGHT, viewportHeight * BODY_VIEWPORT_FRACTION);
  const growth = useGrowingFieldHeight(minimumBodyHeight, { value: body, inputRef });
  const markdown = useCommandBindings(body, onChangeBody, onBodySelectionChange, inputRef);
  const onKeyPress = useMarkdownKeyCommands(body, markdown);
  const { toolbarState, runCommand } = useToolbarCommands(body, markdown, inputRef);
  const mirrored = useLiveMirrorEnabled();
  const sourceSelection = useSourceCaret(body, markdown, inputRef);
  return (
    <>
      <MarkdownFormatToolbar state={toolbarState} onCommand={runCommand} />
      <View style={liveStyles.frame}>
        {mirrored ? (
          <LiveMarkdownMirror body={body} selection={sourceSelection} textStyle={LIVE_TAB_STYLE} />
        ) : null}
        <TextInput
          ref={inputRef}
          style={[
            styles.bodyInput,
            writingFieldFocus,
            growth.style,
            mirrored ? [liveStyles.inputMirrored, LIVE_FIELD_WEB_STYLE, LIVE_TAB_STYLE] : null,
          ]}
          value={body}
          onChangeText={markdown.changeBody}
          onContentSizeChange={growth.onContentSizeChange}
          onLayout={growth.onLayout}
          selection={markdown.selection}
          onSelectionChange={markdown.changeSelection}
          onKeyPress={onKeyPress}
          placeholder={bodyPlaceholder}
          placeholderTextColor={colors.paper.inkSoft}
          selectionColor={writingField.caret}
          cursorColor={writingField.caret}
          multiline
          scrollEnabled={false}
          accessibilityLabel="Entry body"
          testID="journal-body-input"
        />
      </View>
    </>
  );
}

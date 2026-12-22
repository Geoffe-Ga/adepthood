/**
 * The journal editor's commands, and the keys that name them.
 *
 * Pure: a key descriptor in, a command out; a command and the current body in,
 * a {@link CommandResult} out. The text field decides what to do with the
 * result, so this can be tested without a renderer and shared by the keyboard
 * and the touch toolbar.
 *
 * The three result kinds exist because the keyboard has to answer a question
 * the toolbar does not: whether to stop the browser's own handling of the key.
 * ``edit`` and ``consumed`` both claim the key; only ``pass`` lets it through.
 */
import { parseJournalMarkdown, type DelimitedStyle } from './journalMarkdown';
import {
  blockStyleState,
  cycleListStyle,
  headingLevelAt,
  listKindAt,
  toggleBlockStyle,
  toggleHeadingLevel,
  type BlockStyle,
  type HeadingLevel,
  type ListKind,
} from './markdownBlockToggle';
import type { MarkdownEdit, MarkdownSelection } from './markdownEditing';
import { listLevelAt, shiftListLines, type ShiftDirection } from './markdownIndent';
import { sourceRange, styleActiveAt, toggleInlineStyle } from './markdownInlineToggle';
import { linkActiveAt, toggleLink } from './markdownLinkToggle';

/** The toolbar's List control: one step along bullet, number, checkbox, prose. */
export type ListCycleCommand = 'list';

/** The keyboard's heading commands: one level named directly, rather than a step. */
export type HeadingLevelCommand = 'heading1' | 'heading2' | 'heading3';

/**
 * What an editor action does: style or link the selection, turn its lines into
 * a list, checklist, quote or heading, step them along the list cycle, or move
 * its list items a level.
 */
export type MarkdownCommand =
  DelimitedStyle | 'link' | BlockStyle | HeadingLevelCommand | ListCycleCommand | ShiftDirection;

const BLOCK_STYLES: ReadonlySet<MarkdownCommand> = new Set<BlockStyle>([
  'bullet',
  'ordered',
  'task',
  'quote',
  'heading',
]);

function isBlockStyle(command: MarkdownCommand): command is BlockStyle {
  return BLOCK_STYLES.has(command);
}

const HEADING_LEVELS: Readonly<Record<HeadingLevelCommand, HeadingLevel>> = Object.freeze({
  heading1: 1,
  heading2: 2,
  heading3: 3,
});

function isHeadingLevel(command: MarkdownCommand): command is HeadingLevelCommand {
  return command in HEADING_LEVELS;
}

/** The parts of a keyboard event the dispatcher reads (a DOM KeyboardEvent fits). */
export interface MarkdownKeyEvent {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  /** The physical key (``KeyB``), independent of the layout. */
  code?: string;
}

/**
 * The modifier a platform's formatting shortcuts use: Command on Apple
 * platforms, Control elsewhere. Accepting both would steal macOS's own
 * Ctrl+B / Ctrl+I caret-movement keys.
 */
export type PrimaryModifier = 'meta' | 'ctrl';

/** Commands by the lower-case Latin letter that names them. */
type LetterCommands = Readonly<Record<string, MarkdownCommand>>;

/** The legacy keyCode browsers report for every keystroke inside an IME composition. */
export const IME_COMPOSITION_KEYCODE = 229;

/**
 * The commands a letter names with the primary modifier alone. Obsidian has no
 * default for code or strikethrough, so those follow Discord and Google Docs.
 */
const SHORTCUT_LETTERS: LetterCommands = Object.freeze({
  b: 'bold',
  i: 'italic',
  u: 'underline',
  e: 'code',
  k: 'link',
});

/** The commands a letter names with Shift held as well. */
const SHIFT_LETTERS: LetterCommands = Object.freeze({ x: 'strike', h: 'highlight' });

/**
 * How a physical letter key is named, for layouts whose keys are not Latin
 * letters (Cyrillic, Greek, Hebrew, Arabic...): there Ctrl+B reports ``key``
 * 'и', and only ``code`` still says KeyB.
 */
const LETTER_CODE = /^Key([A-Z])$/u;

/**
 * The digit chords: the primary modifier, Shift and a digit key name a list
 * kind directly -- 7 a numbered list, 8 a bulleted list, 9 a checklist. Shift
 * changes what a digit key reports (9 is ``(`` on a US layout, ``)`` on a
 * German one), so the physical key decides whenever it is known.
 */
const LIST_CODES: Readonly<Record<string, ListKind>> = Object.freeze({
  Digit7: 'ordered',
  Digit8: 'bullet',
  Digit9: 'task',
});
/** What those chords report where no physical key is: the digit, or the US layout's symbol. */
const LIST_KEYS: Readonly<Record<string, ListKind>> = Object.freeze({
  '7': 'ordered',
  '&': 'ordered',
  '8': 'bullet',
  '*': 'bullet',
  '9': 'task',
  '(': 'task',
});

/**
 * The Alt chords: the primary modifier, Alt and a digit key name a heading level.
 */
const HEADING_CODES: Readonly<Record<string, HeadingLevelCommand>> = Object.freeze({
  Digit1: 'heading1',
  Digit2: 'heading2',
  Digit3: 'heading3',
});
const HEADING_KEYS: Readonly<Record<string, HeadingLevelCommand>> = Object.freeze({
  '1': 'heading1',
  '2': 'heading2',
  '3': 'heading3',
});

/** A Latin letter: a layout that reports one means it, so ``code`` is not consulted. */
const LATIN_LETTER = /^[a-z]$/iu;

/** The outcome of running a command against the body. */
export type CommandResult =
  { kind: 'edit'; edit: MarkdownEdit } | { kind: 'consumed' } | { kind: 'pass' };

/** The editor state a toolbar reflects. */
export interface MarkdownCommandState {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  highlight: boolean;
  code: boolean;
  link: boolean;
  /** Line-level styles: whether every touched line is a bullet, number, task, quote or heading. */
  bullet: boolean;
  ordered: boolean;
  task: boolean;
  quote: boolean;
  heading: boolean;
  /** The level the Heading control steps from: the first touched line's, or null off a heading. */
  headingLevel: number | null;
  /** The list kind the List control steps from: the first touched line's, or null off a list. */
  list: ListKind | null;
  /** The caret's list level (0 = flush), or null off a list line. */
  listLevel: number | null;
}

const TAB_KEY = 'Tab';

function isComposing(event: MarkdownKeyEvent): boolean {
  return event.isComposing === true || event.keyCode === IME_COMPOSITION_KEYCODE;
}

/** The command a letter key names, by the letter its layout reports or else its physical key. */
function letterCommand(event: MarkdownKeyEvent, commands: LetterCommands): MarkdownCommand | null {
  const letter = LATIN_LETTER.test(event.key) ? event.key : LETTER_CODE.exec(event.code ?? '')?.[1];
  return letter == null ? null : (commands[letter.toLowerCase()] ?? null);
}

/** The command a Shift chord names: a list kind's or a letter's, so Shift+B / I / U stay unclaimed. */
function shiftShortcutCommand(event: MarkdownKeyEvent): MarkdownCommand | null {
  const list = event.code == null ? LIST_KEYS[event.key] : LIST_CODES[event.code];
  return list ?? letterCommand(event, SHIFT_LETTERS);
}

/**
 * The heading level an Alt chord names.
 *
 * With Command held nothing is typed, so the physical key decides: Option+1
 * reports ``¡``. With Control it has to report the digit itself, because
 * Windows sends AltGr as Control+Alt, and there the same keys type ``@`` or
 * ``#`` on many layouts: a writer's character always wins over the shortcut.
 */
function altShortcutCommand(
  event: MarkdownKeyEvent,
  primary: PrimaryModifier,
): MarkdownCommand | null {
  if (event.shiftKey === true) return null;
  const byKey = HEADING_KEYS[event.key];
  if (primary === 'ctrl' || event.code == null) return byKey ?? null;
  return HEADING_CODES[event.code] ?? null;
}

/** The formatting shortcut a key names, or null for any other key. */
function shortcutCommand(
  event: MarkdownKeyEvent,
  primary: PrimaryModifier,
): MarkdownCommand | null {
  const primaryHeld = primary === 'meta' ? event.metaKey === true : event.ctrlKey === true;
  const otherHeld = primary === 'meta' ? event.ctrlKey === true : event.metaKey === true;
  if (!primaryHeld || otherHeld) return null;
  if (event.altKey === true) return altShortcutCommand(event, primary);
  if (event.shiftKey === true) return shiftShortcutCommand(event);
  return letterCommand(event, SHORTCUT_LETTERS);
}

/** Tab indents and Shift+Tab outdents; Tab with Ctrl, Cmd or Alt is not the editor's. */
function tabCommand(event: MarkdownKeyEvent): MarkdownCommand | null {
  if (event.ctrlKey === true || event.metaKey === true || event.altKey === true) return null;
  return event.shiftKey === true ? 'outdent' : 'indent';
}

/**
 * The command a key names, or null when the key is not the editor's.
 *
 * Alt maps only in the heading chords (it composes characters on many layouts),
 * and nothing maps while an IME composition is active: those keystrokes belong
 * to the IME.
 */
export function keyCommand(
  event: MarkdownKeyEvent,
  primary: PrimaryModifier,
): MarkdownCommand | null {
  if (isComposing(event)) return null;
  if (event.key === TAB_KEY) return tabCommand(event);
  return shortcutCommand(event, primary);
}

/** The edit a command that claims its key makes, or null when it has nothing to do. */
function formattingEdit(
  body: string,
  selection: MarkdownSelection,
  command: Exclude<MarkdownCommand, ShiftDirection>,
): MarkdownEdit | null {
  if (command === 'list') return cycleListStyle(body, selection);
  if (command === 'link') return toggleLink(body, selection);
  if (isBlockStyle(command)) return toggleBlockStyle(body, selection, command);
  if (isHeadingLevel(command)) return toggleHeadingLevel(body, selection, HEADING_LEVELS[command]);
  return toggleInlineStyle(body, selection, command);
}

/** Run a command against the body at a UTF-16 selection. */
export function applyMarkdownCommand(
  body: string,
  selection: MarkdownSelection,
  command: MarkdownCommand,
): CommandResult {
  if (command === 'indent' || command === 'outdent') {
    // Nothing to move -- prose, or an outdent at level 0 -- lets the key
    // through, so Tab and Shift+Tab still move focus and never trap it.
    const shifted = shiftListLines(body, selection, command);
    return shifted == null ? { kind: 'pass' } : { kind: 'edit', edit: shifted };
  }
  const edit = formattingEdit(body, selection, command);
  // A refused toggle still claims the key: the writer asked for formatting,
  // and the browser's own Cmd+B / Cmd+U would do something unrelated.
  return edit == null ? { kind: 'consumed' } : { kind: 'edit', edit };
}

/** What each command's control should show at this selection. */
export function markdownCommandState(
  body: string,
  selection: MarkdownSelection,
): MarkdownCommandState {
  // Read on every keystroke and caret move, so the body is parsed once for all of them.
  const document = parseJournalMarkdown(body);
  const range = sourceRange(body, selection);
  const isOn = (style: DelimitedStyle): boolean => styleActiveAt(document, range, style);
  return {
    bold: isOn('bold'),
    italic: isOn('italic'),
    underline: isOn('underline'),
    strike: isOn('strike'),
    highlight: isOn('highlight'),
    code: isOn('code'),
    link: linkActiveAt(document, range),
    ...blockStyleState(body, selection),
    headingLevel: headingLevelAt(body, selection),
    list: listKindAt(body, selection),
    listLevel: listLevelAt(body, selection.start),
  };
}

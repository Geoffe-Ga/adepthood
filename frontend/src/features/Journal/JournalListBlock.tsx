/**
 * Read-mode layout of a list block: one row per source line, with a hanging
 * indent (#3252).
 *
 * A bullet, numbered or task line is drawn as a row of three cells -- its
 * indent, its marker column, and its text -- so a line that wraps starts every
 * later visual line on the text column, never back under the marker. The
 * marker is decoration, as it always was: the writer's own ``- `` / ``1. `` /
 * ``- [ ] `` stays hidden at its source offset, so every stored anchor keeps
 * addressing the same code points and an anchored run is still a nested
 * ``<Text>`` inside the line's text cell.
 *
 * A task's marker is a drawn checkbox, not a character: an open and a ticked
 * box are the same lucide square at the same size and stroke, so ticking one
 * changes what is inside the box and nothing about the box. (The font's own
 * ballot-box characters came from whichever fallback face had them, at
 * whatever size and weight that face drew each one.)
 *
 * The marker column has one width for every item of a block, so ``9.`` and
 * ``10.`` share a text column and a nested item's text always sits its indent
 * to the right of its parent's. Nothing is measured in script: each row's
 * column holds an unseen copy of every marker shape in the block (the
 * "sizers"), and the layout engine makes the column as wide as the widest of
 * them, in whatever face the body is set in. A row whose marker is the block's
 * only shape needs no copy and simply sits in the column.
 *
 * A list item's continuation line (#3800: an unmarked line under the item's
 * text, see ``continuedItem``) is a row too. It takes its item's indent and
 * the same sizers, and draws no marker, so its text starts where the item's
 * does.
 *
 * Shared by {@link HighlightedBody} (the entry reader) and
 * {@link ReadOnlyMarkdownText} (previews), so the two cannot drift. Not named
 * ``markdown*``: ``journalMarkdownPurity.test.ts`` reserves that prefix for
 * modules that import no React Native.
 */
import { Square, SquareCheck } from 'lucide-react-native';
import React from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import type { PressableProps, StyleProp, TextStyle, ViewStyle } from 'react-native';

import {
  markdownRuns,
  type JournalMarkdownBlock,
  type JournalMarkdownDocument,
  type JournalMarkdownLine,
} from './journalMarkdown';

import { decorativeHidden } from '@/components/a11yHidden';
import { colors } from '@/design/tokens';

/**
 * The bullet glyph a list item renders.
 *
 * Renderer decoration, deliberately NOT a character in the source stream: the
 * writer's own marker stays at its source offset (hidden), so every anchor the
 * backend stores keeps addressing the same code points.
 */
const JOURNAL_BULLET_GLYPH = '• ';
/** Rows and their marker cells hang from the top-left, never centred or stretched. */
const FLEX_START = 'flex-start';
/** One column of rendered list indent, matching the measured indent width. */
const JOURNAL_INDENT_COLUMN = ' ';

/**
 * The checkbox a task line draws in place of the writer's hidden ``- [ ] ``:
 * one square, empty or ticked. Decoration like the bullet glyph, never a
 * character in the source stream.
 */
export const JOURNAL_TASK_ICONS = Object.freeze({ open: Square, done: SquareCheck });

/** The body size a checkbox scales from when the caller's type names none. */
const DEFAULT_BODY_FONT_SIZE = 14;
/** The line box a body face gets when the caller's type names no line height. */
const DEFAULT_LINE_HEIGHT_RATIO = 1.4;
/**
 * A checkbox's side, in ems of the body it sits in. A lucide square inks the
 * middle three quarters of its frame, so this draws a box about as tall as a
 * capital letter beside it.
 */
const TASK_BOX_EM = 1.1;
/** The space between a checkbox and its text, in ems: a word space, as the bullet's is. */
const TASK_GAP_EM = 0.3;
/** Stroke of the box and its tick: the weight of the body face's own stems. */
const TASK_BOX_STROKE = 1.75;

/** A native task glyph's transparent reach: at least 44dp without changing its ink. */
const TASK_HIT_SLOP = Object.freeze({ top: 12, right: 14, bottom: 12, left: 14 });

/** Kinds drawn as a list: one hanging-indent row per line. */
const LIST_BLOCK_KINDS: ReadonlySet<JournalMarkdownBlock['kind']> = new Set([
  'bullet',
  'ordered',
  'task',
]);

/** Whether a block is laid out by {@link renderListRows}. */
export function isListBlock(block: JournalMarkdownBlock): boolean {
  return LIST_BLOCK_KINDS.has(block.kind);
}

interface TaskKeyEvent {
  key?: string;
  nativeEvent?: { key?: string };
  preventDefault: () => void;
  stopPropagation: () => void;
}

// Pressable forwards onKeyDown to its host even though PressableProps omits it.
type TaskBoxProps = PressableProps & {
  onKeyDown?: (_event: TaskKeyEvent) => void;
};
const TaskBox = Pressable as React.ComponentType<TaskBoxProps>;

/** A read-mode task press, addressed by the source line's code-point start. */
export type TaskPress = (_lineStart: number) => void;

/** A press on the box ticks the task and goes no further (the row may sit in an anchor). */
function taskOnPress(onTaskPress: TaskPress, lineStart: number): PressableProps['onPress'] {
  return (event) => {
    event?.stopPropagation();
    onTaskPress(lineStart);
  };
}

/**
 * The Space half of the checkbox keyboard contract. A pressable already answers
 * Enter on every platform; on the web it answers Space only for a button role,
 * so a checkbox has to take Space itself. Enter is left alone here, or it would
 * tick the box twice.
 */
function taskOnKeyDown(onTaskPress: TaskPress, lineStart: number): TaskBoxProps['onKeyDown'] {
  return (event) => {
    const key = event.key ?? event.nativeEvent?.key;
    if (key !== ' ') return;
    event.preventDefault();
    event.stopPropagation();
    onTaskPress(lineStart);
  };
}

/** RN Web drops a checkbox's state unless its ARIA spelling is explicit. */
function taskStateProps(checked: boolean): PressableProps {
  const native = { accessibilityState: { checked } };
  if (Platform.OS !== 'web') return native;
  return { ...native, 'aria-checked': checked } as PressableProps;
}

/** The checkbox box of a block: its side, and the cell it is centred in. */
interface TaskBoxMetrics {
  size: number;
  /** One line of the body tall, so the box sits on the item's first line. */
  cell: ViewStyle;
}

/** Size a checkbox from the body type beside it, so it grows with the text. */
function taskBoxMetrics(textStyle: StyleProp<TextStyle>): TaskBoxMetrics {
  const flat = StyleSheet.flatten(textStyle) ?? {};
  const fontSize = flat.fontSize ?? DEFAULT_BODY_FONT_SIZE;
  const size = Math.round(fontSize * TASK_BOX_EM);
  return {
    size,
    cell: {
      width: size + Math.round(fontSize * TASK_GAP_EM),
      height: flat.lineHeight ?? Math.round(fontSize * DEFAULT_LINE_HEIGHT_RATIO),
    },
  };
}

/** What a bullet or numbered line draws in its marker column, gap included. */
function listMarkerText(document: JournalMarkdownDocument, line: JournalMarkdownLine): string {
  if (line.kind === 'ordered') {
    // As typed (``3.`` / ``3)``). The separator after the delimiter may be a
    // tab; a space is drawn instead.
    return `${document.chars.slice(line.indentEnd, line.contentStart - 1).join('')} `;
  }
  return JOURNAL_BULLET_GLYPH;
}

/**
 * The shape of a marker, for sizing its column: every digit reads as ``0``, so
 * a hundred-item list has three shapes (``0. ``, ``00. ``, ``000. ``) rather
 * than a hundred. Tabular numerals make a shape exactly as wide as each marker
 * it stands for; where a face has none, the column is still one width for the
 * whole block, which is what keeps the text column true.
 */
function markerShape(marker: string): string {
  return marker.replaceAll(/\d/gu, '0');
}

/**
 * The block's distinct marker shapes, in the order they first appear. A task
 * block has none: every checkbox is the same box, so its column needs no sizer.
 */
function markerShapes(document: JournalMarkdownDocument, block: JournalMarkdownBlock): string[] {
  const shapes: string[] = [];
  if (block.kind === 'task') return shapes;
  for (const line of block.lines) {
    // A continuation line has no marker; it borrows the column its item sized.
    if (line.owner != null) continue;
    const shape = markerShape(listMarkerText(document, line));
    if (!shapes.includes(shape)) shapes.push(shape);
  }
  return shapes;
}

/** Everything the rows of one list block share. */
export interface ListBlockLayout {
  document: JournalMarkdownDocument;
  block: JournalMarkdownBlock;
  /** The body type every cell is set in; typography only, no box styles. */
  textStyle: StyleProp<TextStyle>;
  /** Finished-entry task glyphs become controls only when this is supplied. */
  onTaskPress?: TaskPress;
}

interface MarkerProps {
  layout: ListBlockLayout;
  line: JournalMarkdownLine;
  text: string;
  /** Lifted out of the flow onto the column's edge, when sizers hold its width. */
  placed: boolean;
}

interface TaskMarkerProps {
  layout: ListBlockLayout;
  line: JournalMarkdownLine;
}

/**
 * A task line's checkbox: a plain picture in feeds, a control on the finished
 * page. Open or ticked it is the same square in the same cell, so a block of
 * mixed tasks keeps one column and ticking one moves nothing.
 */
function TaskMarker({ layout, line }: TaskMarkerProps): React.JSX.Element {
  const { document, textStyle, onTaskPress } = layout;
  const checked = line.taskChecked === true;
  const { size, cell } = taskBoxMetrics(textStyle);
  const Icon = checked ? JOURNAL_TASK_ICONS.done : JOURNAL_TASK_ICONS.open;
  const testID = `journal-markdown-checkbox-${line.start}`;
  const box = (
    <View style={[styles.taskCell, cell]}>
      <Icon
        {...decorativeHidden()}
        color={colors.paper.inkSoft}
        size={size}
        strokeWidth={TASK_BOX_STROKE}
      />
    </View>
  );
  if (onTaskPress == null) return <View testID={testID}>{box}</View>;
  const label = markdownRuns(document, line.contentStart, line.end)
    .map((run) => run.text)
    .join('')
    .trim();
  return (
    <TaskBox
      style={styles.taskTarget}
      onPress={taskOnPress(onTaskPress, line.start)}
      onKeyDown={taskOnKeyDown(onTaskPress, line.start)}
      accessibilityRole="checkbox"
      {...taskStateProps(checked)}
      accessibilityLabel={label || 'Task item'}
      hitSlop={Platform.OS === 'web' ? undefined : TASK_HIT_SLOP}
      testID={testID}
    >
      {box}
    </TaskBox>
  );
}

/** The style a marker of this kind adds to the body type (its sizers wear it too). */
function markerStyle(kind: JournalMarkdownLine['kind']): TextStyle | null {
  return kind === 'ordered' ? styles.ordinal : null;
}

/** The visible text marker of one row: the writer's number, or a bullet. */
function Marker({ layout, line, text, placed }: MarkerProps): React.JSX.Element {
  const ordered = line.kind === 'ordered';
  return (
    <Text
      selectable={false}
      style={[
        layout.textStyle,
        markerStyle(line.kind),
        placed && (ordered ? styles.placedEnd : styles.placedStart),
      ]}
      testID={`journal-markdown-${ordered ? 'ordinal' : 'marker'}-${line.start}`}
    >
      {text}
    </Text>
  );
}

interface MarkerColumnProps {
  layout: ListBlockLayout;
  line: JournalMarkdownLine;
  shapes: readonly string[];
}

/** An unseen copy of every marker shape in the block: the column's width, no ink. */
function Sizers({
  layout,
  kind,
  shapes,
}: {
  layout: ListBlockLayout;
  kind: JournalMarkdownLine['kind'];
  shapes: readonly string[];
}): React.JSX.Element {
  return (
    <>
      {shapes.map((shape, index) => (
        <Text
          key={shape}
          {...decorativeHidden()}
          selectable={false}
          style={[
            layout.textStyle,
            markerStyle(kind),
            styles.sizer,
            index > 0 && styles.sizerStacked,
          ]}
        >
          {shape}
        </Text>
      ))}
    </>
  );
}

/**
 * The marker column of a task row: the checkbox, or -- on a continuation line
 * (#3800) -- an empty cell of the same width, so its text starts under the
 * item's.
 */
function TaskColumn({ layout, line }: TaskMarkerProps): React.JSX.Element {
  return (
    <View
      style={[styles.markerColumn, layout.onTaskPress != null && styles.markerColumnRaised]}
      testID={`journal-markdown-item-marker-${line.start}`}
    >
      {line.owner == null ? (
        <TaskMarker layout={layout} line={line} />
      ) : (
        <View style={taskBoxMetrics(layout.textStyle).cell} />
      )}
    </View>
  );
}

/**
 * The marker column of one row: as wide as the widest marker shape in the
 * block, with the row's own marker on it.
 *
 * A continuation line (#3800) has the column and nothing on it: the same
 * sizers its item's row holds, so its text cell starts on exactly the item's
 * text column, and no marker of its own.
 */
function MarkerColumn({ layout, line, shapes }: MarkerColumnProps): React.JSX.Element {
  const item = line.owner ?? line;
  if (item.kind === 'task') return <TaskColumn layout={layout} line={line} />;
  const text = line.owner == null ? listMarkerText(layout.document, line) : null;
  // The block's only shape, and exactly this marker: it sizes itself.
  const sizesItself = shapes.length === 1 && shapes[0] === text;
  return (
    <View
      style={[styles.markerColumn, layout.onTaskPress != null && styles.markerColumnRaised]}
      testID={`journal-markdown-item-marker-${line.start}`}
    >
      {sizesItself ? null : <Sizers layout={layout} kind={item.kind} shapes={shapes} />}
      {text == null ? null : (
        <Marker layout={layout} line={line} text={text} placed={!sizesItself} />
      )}
    </View>
  );
}

/**
 * A checked task's text is dimmed, not struck: strikethrough is an inline
 * style of its own. Its continuation lines are its text too, and dim with it.
 */
function itemContent(line: JournalMarkdownLine, content: React.ReactNode[]): React.ReactNode {
  const item = line.owner ?? line;
  if (item.kind !== 'task' || item.taskChecked !== true) return content;
  return (
    <Text style={styles.taskDone} testID={`journal-markdown-task-done-${line.start}`}>
      {content}
    </Text>
  );
}

/** A row's test ID: an item's, or a continuation line's (which has no marker). */
function rowTestID(line: JournalMarkdownLine): string {
  return `journal-markdown-${line.owner == null ? 'item' : 'continuation'}-${line.start}`;
}

/**
 * The rows of a list block, one per source line, in order.
 *
 * A continuation line is a row of its item: the item's indent, the block's
 * marker column with nothing drawn on it, and its own text cell.
 *
 * @param layout - The block and the type it is set in.
 * @param contentOf - The line's visible content (anchored runs included).
 */
export function renderListRows(
  layout: ListBlockLayout,
  contentOf: (_line: JournalMarkdownLine) => React.ReactNode[],
): React.ReactNode[] {
  const shapes = markerShapes(layout.document, layout.block);
  return layout.block.lines.map((line) => (
    <View key={line.start} style={styles.row} testID={rowTestID(line)}>
      {(line.owner ?? line).indentWidth > 0 ? (
        <Text selectable={false} style={layout.textStyle}>
          {JOURNAL_INDENT_COLUMN.repeat((line.owner ?? line).indentWidth)}
        </Text>
      ) : null}
      <MarkerColumn layout={layout} line={line} shapes={shapes} />
      <Text
        style={[layout.textStyle, styles.itemText]}
        testID={`journal-markdown-item-text-${line.start}`}
      >
        {itemContent(line, contentOf(line))}
      </Text>
    </View>
  ));
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: FLEX_START,
  },
  /** Never squeezed by a long item; its width is its widest child's. */
  markerColumn: {
    flexShrink: 0,
    alignItems: FLEX_START,
  },
  /** Keeps a pressable glyph's padded reach above the text cell beside it. */
  markerColumnRaised: {
    zIndex: 1,
  },
  /** The wrapping cell: all the width the indent and marker leave. */
  itemText: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    minWidth: 0,
  },
  /** A marker shape drawn only for its width: no ink. */
  sizer: {
    color: 'transparent',
  },
  /** Every sizer after the first adds width but no second line of height. */
  sizerStacked: {
    height: 0,
    overflow: 'hidden',
  },
  placedStart: {
    position: 'absolute',
    top: 0,
    left: 0,
  },
  /** Numbers are right-aligned, so their delimiters and text column line up. */
  placedEnd: {
    position: 'absolute',
    top: 0,
    right: 0,
  },
  /** The checkbox sits at the column's leading edge, centred on the first line. */
  taskCell: {
    alignItems: FLEX_START,
    justifyContent: 'center',
  },
  /** Padding plus cancelling margins expands the web DOM box without moving its ink. */
  taskTarget: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    marginHorizontal: -14,
    marginVertical: -12,
  },
  /** The writer's own number, soft ink, tabular so the column holds. */
  ordinal: {
    color: colors.paper.inkSoft,
    fontVariant: ['tabular-nums'],
  },
  taskDone: {
    color: colors.paper.inkSoft,
  },
});

/**
 * The body's formatting actions, for writers without a keyboard shortcut --
 * touch, and anyone who would rather press a button.
 *
 * Bold, Italic, Underline, Heading, List, Quote, Strikethrough, Highlight,
 * Code, Link, Indent and Outdent. Every action is always on show; Indent and
 * Outdent are disabled while the caret is off a list item, so the bar never
 * shifts under the writer's thumb.
 *
 * List is one control for three kinds (issue 3826): each press steps the line
 * from prose to a bullet, a number, a checkbox, and back to prose, and its icon
 * and label say which the line is now. Heading is likewise one control for
 * three levels. That keeps the first six styles within reach at phone width
 * without a swipe, as that issue asked; the marks added since (issue 3255) follow
 * them, so none of the six moved out of reach.
 *
 * The actions sit on one line that never wraps: when they outgrow it, the
 * strip scrolls sideways -- a finger swipe on mobile, a click-and-drag (or
 * trackpad pan) on web.
 *
 * Each action runs the same pure command the keyboard does, against the
 * field's own selection, so the toolbar and Cmd+B can never disagree about
 * what "bold" writes. Rendered on every platform in edit mode, so a phone
 * browser at 390px gets it too.
 */
import {
  Bold,
  Code,
  Heading,
  Heading1,
  Heading2,
  Heading3,
  Heading4,
  Heading5,
  Heading6,
  Highlighter,
  Italic,
  Link,
  List,
  ListChecks,
  ListIndentDecrease,
  ListIndentIncrease,
  ListOrdered,
  Strikethrough,
  TextQuote,
  Underline,
  type LucideIcon,
} from 'lucide-react-native';
import React, { useRef } from 'react';
import { Pressable, ScrollView, StyleSheet, View, type PressableProps } from 'react-native';

import { HEADING_CYCLE_DEPTH, nextListKind, type ListKind } from './markdownBlockToggle';
import type { MarkdownCommand, MarkdownCommandState } from './markdownCommands';
import { useWebDragScroll } from './webDragScroll';

import { decorativeHidden } from '@/components/a11yHidden';
import { NAV_ICON_SIZE, NAV_ICON_STROKE } from '@/components/drawer';
import { webPressedState } from '@/components/webAria';
import { BORDER_RADIUS, SPACING, colors, touchTarget } from '@/design/tokens';

export interface MarkdownFormatToolbarProps {
  /** What is in force at the field's selection. */
  state: MarkdownCommandState;
  onCommand: (command: MarkdownCommand) => void;
}

interface ToolbarAction {
  command: MarkdownCommand;
  label: string;
  Icon: LucideIcon;
}

/** The commands whose on/off state the toolbar reads straight from the editor state. */
type ToggleCommand =
  'bold' | 'italic' | 'underline' | 'quote' | 'strike' | 'highlight' | 'code' | 'link';

type ToggleAction = ToolbarAction & { command: ToggleCommand };

/** The styles that open the strip, before the Heading and List controls. */
const LEADING_ACTIONS: readonly ToggleAction[] = [
  { command: 'bold', label: 'Bold', Icon: Bold },
  { command: 'italic', label: 'Italic', Icon: Italic },
  { command: 'underline', label: 'Underline', Icon: Underline },
];

/** The styles after them: Quote for whole lines, then the rest of the inline marks. */
const TRAILING_ACTIONS: readonly ToggleAction[] = [
  { command: 'quote', label: 'Quote', Icon: TextQuote },
  { command: 'strike', label: 'Strikethrough', Icon: Strikethrough },
  { command: 'highlight', label: 'Highlight', Icon: Highlighter },
  { command: 'code', label: 'Code', Icon: Code },
  { command: 'link', label: 'Link', Icon: Link },
];

/** The glyph the Heading control draws at each level the dialect reads. */
const HEADING_ICONS: Readonly<Record<number, LucideIcon>> = Object.freeze({
  1: Heading1,
  2: Heading2,
  3: Heading3,
  4: Heading4,
  5: Heading5,
  6: Heading6,
});

/**
 * The Heading control at a line of ``level``: on a heading, the glyph of its
 * level and a label that names it and what the next press does.
 */
function headingAction(level: number | null): ToolbarAction {
  if (level == null) return { command: 'heading', label: 'Heading', Icon: Heading };
  const then = level < HEADING_CYCLE_DEPTH ? `level ${level + 1}` : 'plain text';
  return {
    command: 'heading',
    label: `Heading: level ${level}. Press for ${then}.`,
    Icon: HEADING_ICONS[level] ?? Heading,
  };
}

/** The glyph the List control draws for each kind; prose shares the bullet list's. */
const LIST_ICONS: Readonly<Record<ListKind, LucideIcon>> = Object.freeze({
  bullet: List,
  ordered: ListOrdered,
  task: ListChecks,
});

/** How the List control's label names each kind. */
const LIST_NAMES: Readonly<Record<ListKind, string>> = Object.freeze({
  bullet: 'bulleted',
  ordered: 'numbered',
  task: 'checkbox',
});

/**
 * The List control at a line of ``kind``: the glyph of what the line is now,
 * and a label that names it and what the next press does.
 */
function listAction(kind: ListKind | null): ToolbarAction {
  const next = nextListKind(kind);
  const now = kind == null ? 'none' : LIST_NAMES[kind];
  const then = next == null ? 'plain text' : LIST_NAMES[next];
  return {
    command: 'list',
    label: `List: ${now}. Press for ${then}.`,
    Icon: LIST_ICONS[kind ?? 'bullet'],
  };
}

const INDENT_ACTION: ToolbarAction = {
  command: 'indent',
  label: 'Indent list item',
  Icon: ListIndentIncrease,
};
const OUTDENT_ACTION: ToolbarAction = {
  command: 'outdent',
  label: 'Outdent list item',
  Icon: ListIndentDecrease,
};

/** Height of the bar under a pressed toggle -- its non-colour, 3:1-contrast state cue. */
const PRESSED_BAR_WIDTH = 2;

/** How far an unavailable action fades, matching the shared Button's disabled state. */
const DISABLED_ACTION_OPACITY = 0.5;

function ToolbarButton({
  action,
  selected,
  toggle = false,
  disabled = false,
  onCommand,
}: {
  action: ToolbarAction;
  selected: boolean;
  /** A style toggle, whose on/off state web assistive technology reads as aria-pressed. */
  toggle?: boolean;
  disabled?: boolean;
  onCommand: (command: MarkdownCommand) => void;
}): React.JSX.Element {
  const { Icon } = action;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={action.label}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={() => onCommand(action.command)}
      style={[
        styles.button,
        selected ? styles.buttonSelected : null,
        disabled ? styles.buttonDisabled : null,
      ]}
      testID={`journal-format-${action.command}`}
      {...(toggle ? webPressedState<PressableProps>(selected) : {})}
    >
      <Icon
        size={NAV_ICON_SIZE}
        strokeWidth={NAV_ICON_STROKE}
        color={selected ? colors.paper.ink : colors.paper.inkSoft}
        {...decorativeHidden()}
      />
    </Pressable>
  );
}

/** Toggles read straight from the editor state, side by side. */
function ToggleButtons({
  actions,
  state,
  onCommand,
}: MarkdownFormatToolbarProps & { actions: readonly ToggleAction[] }): React.JSX.Element {
  return (
    <>
      {actions.map((action) => (
        <ToolbarButton
          key={action.command}
          action={action}
          selected={state[action.command]}
          toggle
          onCommand={onCommand}
        />
      ))}
    </>
  );
}

/** Every style, in strip order: the first toggles, Heading, List, the rest. */
function StyleButtons({ state, onCommand }: MarkdownFormatToolbarProps): React.JSX.Element {
  return (
    <>
      <ToggleButtons actions={LEADING_ACTIONS} state={state} onCommand={onCommand} />
      {/* Pressed on any heading, and on any list kind: the glyph says which. */}
      <ToolbarButton
        action={headingAction(state.headingLevel)}
        selected={state.heading}
        toggle
        onCommand={onCommand}
      />
      <ToolbarButton
        action={listAction(state.list)}
        selected={state.list != null}
        toggle
        onCommand={onCommand}
      />
      <ToggleButtons actions={TRAILING_ACTIONS} state={state} onCommand={onCommand} />
    </>
  );
}

export default function MarkdownFormatToolbar({
  state,
  onCommand,
}: MarkdownFormatToolbarProps): React.JSX.Element {
  const scrollRef = useRef<ScrollView>(null);
  useWebDragScroll(scrollRef);
  const offList = state.listLevel == null;
  return (
    <View accessibilityRole="toolbar" style={styles.toolbar} testID="journal-format-toolbar">
      <ScrollView
        ref={scrollRef}
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.row}
        testID="journal-format-toolbar-scroll"
      >
        <StyleButtons state={state} onCommand={onCommand} />
        <ToolbarButton
          action={INDENT_ACTION}
          selected={false}
          disabled={offList}
          onCommand={onCommand}
        />
        {/* No depth cap, so only outdent has a bound: level 0. */}
        <ToolbarButton
          action={OUTDENT_ACTION}
          selected={false}
          disabled={offList || state.listLevel === 0}
          onCommand={onCommand}
        />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  toolbar: {
    paddingVertical: SPACING.xs,
  },
  /** One line, never wrapped: overflow scrolls instead. */
  row: {
    flexDirection: 'row',
    flexWrap: 'nowrap',
    gap: SPACING.xs,
  },
  button: {
    minWidth: touchTarget.minimum,
    minHeight: touchTarget.minimum,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: BORDER_RADIUS.md,
    borderBottomWidth: PRESSED_BAR_WIDTH,
    borderBottomColor: 'transparent',
  },
  buttonSelected: {
    backgroundColor: colors.paper.backgroundAlt,
    borderBottomColor: colors.paper.ink,
  },
  buttonDisabled: {
    opacity: DISABLED_ACTION_OPACITY,
  },
});

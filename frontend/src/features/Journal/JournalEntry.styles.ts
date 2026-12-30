/**
 * Styles for the long-form journal writing surface (journal-resonance).
 *
 * Deliberately separate from the old chat ``Journal.styles`` — this is an
 * editorial page (paper ground, serif body, reserved margin column), not a
 * message list. Tokens only.
 */
import { StyleSheet } from 'react-native';

import {
  contentColumn,
  BORDER_RADIUS,
  SPACING,
  accent,
  colors,
  editorialType,
  ink,
  journalLayout,
  journalSheet,
  paperShadow,
  spacing,
  touchTarget,
} from '@/design/tokens';

/** Warm left rule on the live quote preview, in dp — mirrors the reflection
 *  panel's pending-quote stripe so both promote surfaces read as one language. */
const PREVIEW_STRIPE_WIDTH = 3;

/**
 * The floating writing timer's baseline above the page edge, at every width:
 * one resonance-button band (offset, height and breathing gap). Resonance used
 * to float in that band on a phone; it now sits in the margin's flow (#3004),
 * and the name keeps the measure it was sized from.
 *
 * The page inset it sizes applies to the writing surface ONLY, via
 * ``pageWithFloatingAction``: the reading view has nothing floating, so
 * reserving the band there would leave a dead strip under the last line of the
 * entry. The one exception is quote selection, whose promote pill floats at
 * this same lift (#3134) and which reserves its own band only while it is open
 * (``FLOATING_PILL_RESERVE``).
 */
export const RESONANCE_BUTTON_CLEARANCE = SPACING.xl + touchTarget.minimum + SPACING.md;

/**
 * The floating writing band's lowered baseline: just a breathing gap above the
 * page edge. A band too short to hold its own content above the resonance-sized
 * lift (the idle timer's wrapped presets at 200% zoom on a phone, #3403) gives
 * that lift up before it hides anything behind an inner scroll; nothing floats
 * in the lift any more, so lowering covers no control.
 */
export const WRITING_BAND_LOWERED_CLEARANCE = SPACING.md;

/** The inset above and below the floating footer's one row (#3134). */
const FLOATING_FOOTER_INSET = spacing(1);

/** The floating footer's height: its row, one touch target tall, between two insets. */
const FLOATING_FOOTER_HEIGHT = FLOATING_FOOTER_INSET + touchTarget.minimum + FLOATING_FOOTER_INSET;

/** The breath left between the end of the text and the top of the pill resting under it. */
const FLOATING_PILL_BREATH = SPACING.sm;

/**
 * The band the quote-selection surface leaves between its field and its
 * floating footer, where the promote pill floats once the end of the text is
 * in view (#3134). With the footer it reaches the pill's top -- its
 * ``RESONANCE_BUTTON_CLEARANCE`` lift plus its touch-target height -- and a
 * breath beyond, so the pill never lies over text that cannot be scrolled
 * clear of it: a short entry, the end of a long one, or the bounded field on
 * native.
 */
const FLOATING_PILL_RESERVE =
  RESONANCE_BUTTON_CLEARANCE + touchTarget.minimum + FLOATING_PILL_BREATH - FLOATING_FOOTER_HEIGHT;

/**
 * Minimum row geometry for the floating writing timer. Readout and controls
 * occupy one row; idle presets have the same minimum height but can wrap for
 * enlarged text. WritingSessionSurface reports the resulting band's actual
 * height, and the page reserves whichever is larger: that measurement or the
 * baseline clearance below.
 */
export const WRITING_TIMER_ROW_HEIGHT = touchTarget.minimum;
/** Readout-and-controls, plus the preset row the idle timer adds beneath it. */
export const WRITING_TIMER_MAX_ROWS = 2;
export const WRITING_TIMER_PILL_PADDING_V = SPACING.xs;
export const WRITING_TIMER_ROW_GAP = SPACING.xs;

/** Baseline readout and preset rows before measured text reflow. */
const WRITING_TIMER_EXPANDED_MAX_HEIGHT =
  WRITING_TIMER_PILL_PADDING_V * 2 +
  WRITING_TIMER_ROW_HEIGHT * WRITING_TIMER_MAX_ROWS +
  WRITING_TIMER_ROW_GAP * (WRITING_TIMER_MAX_ROWS - 1);
/** The laptop rail stacks its readout, pause/resume, and stop touch targets. */
const WRITING_TIMER_DOCKED_MAX_HEIGHT = WRITING_TIMER_ROW_HEIGHT * 3;

/** Baseline timer height; measured wrapped rows can reserve more space. */
export const WRITING_TIMER_PILL_MAX_HEIGHT = Math.max(
  WRITING_TIMER_EXPANDED_MAX_HEIGHT,
  WRITING_TIMER_DOCKED_MAX_HEIGHT,
);

/**
 * Bottom inset for the writing surface, reserving BOTH floating affordances:
 * the resonance button in the lower band and the writing timer stacked a full
 * touch target above it.
 *
 * One inset covering the taller of the two, not a second one added beside it —
 * the timer sits at ``RESONANCE_BUTTON_CLEARANCE``, so the page has to clear
 * that plus the timer's own height plus the same breathing gap.
 */
export const WRITING_TIMER_CLEARANCE =
  RESONANCE_BUTTON_CLEARANCE + WRITING_TIMER_PILL_MAX_HEIGHT + SPACING.md;

/**
 * The body's glyph metrics, shared by the text field and the live mirror drawn
 * behind it. The mirror has to lay text out exactly as the field does, so the
 * two spread this one fragment instead of each spelling the font. ``fontStyle``
 * and ``letterSpacing`` are pinned rather than inherited: a textarea resets
 * them in the browser's own stylesheet, while the mirror would otherwise
 * inherit whatever an ancestor set.
 */
export const LIVE_BODY_FONT = {
  ...editorialType.body,
  fontStyle: 'normal',
  letterSpacing: 0,
} as const;

/**
 * The inset before the body's first line. It belongs on a BLOCK box: the
 * mirror applies it to its container, because react-native-web renders a
 * top-level Text as ``display: inline``, where vertical padding moves no line.
 */
export const LIVE_BODY_INSET = {
  paddingTop: spacing(1.5),
} as const;

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: colors.paper.desk,
  },
  /**
   * The care notes above the page: as tall as they need, up to a share of the
   * screen that leaves the page in sight, and scrolling past that (#3480).
   */
  careSurfaces: {
    flexGrow: 0,
    flexShrink: 0,
    maxHeight: '60%',
  },
  /** The care cards share the sheet's margins; the scroller itself stays full width. */
  careSurfacesContent: contentColumn,
  /**
   * The writing desk, and the dock for the sources panel (#2883). The panel
   * draws in its own Modal at every width (#3133), so the row holds the desk
   * alone and the page lays out exactly as before.
   */
  composeRow: {
    flex: 1,
    flexDirection: 'row',
  },
  /** Padded desk so the deeper ground shows as a border around the lifted sheet. */
  desk: {
    flex: 1,
    paddingHorizontal: journalSheet.deskPaddingH,
    paddingTop: journalSheet.deskPaddingTop,
  },
  /** The floating paper sheet: lighter ground, soft warm shadow, rounded top. */
  sheet: {
    flex: 1,
    width: '100%',
    maxWidth: journalLayout.pageMaxWidth + journalLayout.marginColumnWidth,
    alignSelf: 'center',
    backgroundColor: colors.paper.background,
    borderTopLeftRadius: journalSheet.cornerRadius,
    borderTopRightRadius: journalSheet.cornerRadius,
    // A barely-there lit paper edge so the lifted sheet catches light at its
    // border (pairs with the shadow below; not a hard box outline).
    borderTopWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
    borderColor: colors.paper.sheetEdge,
    ...paperShadow.sheet,
  },
  sheetNarrow: {
    maxWidth: '100%',
  },
  pageScroll: {
    flex: 1,
  },
  pageScrollContent: {
    flexGrow: 1,
  },
  /** The two-column page inside the sheet (width cap + centring live on the sheet). */
  page: {
    flex: 1,
    flexDirection: 'row',
    width: '100%',
    paddingHorizontal: journalLayout.pageHorizontalPadding,
  },
  pageNarrow: {
    flexDirection: 'column',
  },
  /**
   * Only while something floats over the page: hold the band the floating
   * affordances cover. Sized to the topmost of them (the writing timer), so the
   * save hint, the Finish link and the stacked margin column clear both.
   */
  pageWithFloatingAction: {
    paddingBottom: WRITING_TIMER_CLEARANCE,
  },
  writingColumn: {
    flex: 1,
  },
  /** ScrollView content: grows to fill, so an empty page is still tappable. */
  writingColumnContent: {
    flexGrow: 1,
    paddingVertical: spacing(3),
    paddingRight: SPACING.md,
  },
  marginColumn: {
    width: journalLayout.marginColumnWidth,
    paddingLeft: journalLayout.marginNoteGap,
    paddingRight: journalLayout.marginNoteGap,
    paddingVertical: spacing(3),
    // Faint page-margin rule between the writing column and the marginalia —
    // intentionally hairline-light so it reads as a margin, not a divider.
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderLeftColor: colors.paper.hairline,
  },
  marginColumnNarrow: {
    width: '100%',
    paddingLeft: 0,
    paddingRight: 0,
    // When the marginalia stacks under the writing area, rule the top instead.
    borderLeftWidth: 0,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.paper.hairline,
    paddingTop: spacing(2),
    marginTop: spacing(1),
  },
  titleInput: {
    ...editorialType.title,
    color: colors.paper.ink,
    paddingVertical: spacing(1),
    flexShrink: 1,
  },
  bodyInput: {
    ...LIVE_BODY_FONT,
    ...LIVE_BODY_INSET,
    color: colors.paper.ink,
    // A growing multiline field; flexGrow fills the writing column's
    // available height while minHeight keeps the blank page inviting.
    flexGrow: 1,
    minHeight: 240,
    textAlignVertical: 'top',
  },
  hairline: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.paper.hairline,
    marginVertical: spacing(1),
  },
  /** The line under the body: save state on the left, live word count on the right. */
  writingFooter: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: spacing(2),
  },
  /**
   * The action rail below the save state, at phone and desktop widths: Finish
   * alone, centred by the row — under the text box. Page-level doors (Sources,
   * the camera) live in the exit row instead (#3002), so nothing flanks it.
   */
  writingControlsRow: {
    flexDirection: 'row',
    flexWrap: 'nowrap',
    alignItems: 'center',
    justifyContent: 'center',
    gap: SPACING.sm,
    paddingTop: spacing(2),
  },
  /** A Finish failure reads beneath the centred button it belongs to. */
  finishError: {
    textAlign: 'center',
  },
  /** Finish keeps its label but may shrink rather than overflow the narrowest rail. */
  writingPrimaryControl: {
    flexShrink: 1,
  },
  saveStatusRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: SPACING.xs,
  },
  saveRetry: {
    minHeight: touchTarget.minimum,
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.xs,
    paddingHorizontal: SPACING.sm,
  },
  saveRetryLabel: {
    ...editorialType.action,
    color: accent.primary,
  },
  /**
   * The page's quiet caption face, shared by every footer line that reports
   * state rather than offering an action: the save hint, the live word count
   * beside it, and the quote-inclusion hint. They sit at one weight on purpose
   * — the count is reference the writer glances at, not a target that should
   * out-shout the save state.
   */
  savedHint: {
    ...editorialType.caption,
    color: colors.paper.inkSoft,
    paddingTop: spacing(1),
  },
  marginError: {
    ...editorialType.caption,
    color: colors.danger,
    paddingTop: spacing(1),
  },
  /**
   * A pass that found nothing to say. Soft ink on paper, deliberately not the
   * danger red of ``marginError`` beside it: the pass worked, and colouring a
   * considered "nothing yet" as a fault would read as the page scolding the
   * writer for what they wrote.
   */
  marginNotice: {
    ...editorialType.caption,
    color: colors.paper.inkSoft,
    paddingTop: spacing(1),
    paddingBottom: spacing(1),
  },
  /** Warm paper-toned notice (not a red panic block) for a failed entry load. */
  loadErrorBanner: {
    marginHorizontal: journalSheet.deskPaddingH,
    marginTop: spacing(1),
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    backgroundColor: colors.paper.background,
    borderRadius: BORDER_RADIUS.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.paper.sheetEdge,
  },
  loadErrorText: {
    ...editorialType.caption,
    color: colors.danger,
  },
  carryWaitingText: {
    ...editorialType.caption,
    color: colors.paper.inkSoft,
  },
  marginNoteSlot: {
    marginBottom: journalLayout.marginNoteGap,
  },
  /** The margin's note stream: the origin its aligned slots are placed from. */
  marginStream: {
    position: 'relative',
  },
  /**
   * A slot placed beside its passage (#2418): pinned to the stream's full width,
   * its ``top`` supplied by the solver. The solver owns the gap, so no margin.
   */
  marginNoteSlotAligned: {
    position: 'absolute',
    left: 0,
    right: 0,
  },
  controlLink: {
    ...editorialType.action,
    color: accent.primary,
    paddingTop: spacing(2),
  },
  /**
   * The reading view's action row, closing the reading column under the save
   * hint: Promote alone (#3004). Resonance lives in the margin and Edit in the
   * exit row, as they do while writing.
   */
  readActionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    maxWidth: '100%',
    paddingTop: spacing(2),
  },
  /**
   * A doubled-text phone leaves the reading column narrower than the shared
   * button's desktop inset. Let this one quiet link yield to the paper, while
   * retaining a comfortable inset and the 44dp touch floor (#3457).
   */
  readActionButton: {
    flexShrink: 1,
    minWidth: 0,
    maxWidth: '100%',
    paddingHorizontal: SPACING.md,
  },
  /** The phrase may take two centred lines, but each word remains whole. */
  readActionLabel: {
    flexShrink: 1,
    textAlign: 'center',
  },
  /**
   * The page's exit row, above the sheet: the optional "Back to reading" return,
   * the API-key door, a reflection's Sources while writing (#3002), the camera
   * while writing, and the always-present close, clustered at the trailing edge
   * so the writer finds one way out wherever they arrived from.
   */
  entryExitRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: SPACING.md,
    paddingHorizontal: journalSheet.deskPaddingH,
  },
  entryIconButton: {
    minWidth: touchTarget.minimum,
    minHeight: touchTarget.minimum,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** Read-mode quote affordances (Promote / Remove promotion): 44dp touch floor. */
  quoteActionButton: {
    minHeight: touchTarget.minimum,
    justifyContent: 'center',
  },
  /** Row holding the Promote / Cancel actions under the span-selection field. */
  quoteSelectActions: {
    flexDirection: 'row',
    gap: SPACING.md,
    paddingTop: spacing(1),
    alignItems: 'center',
  },
  /**
   * The read-only mirror of the body the reader selects a passage from. Same
   * face and inset as ``bodyInput`` but no blank-page floor or ``flexGrow``:
   * ``useGrowingFieldHeight`` sizes it to its text so it is part of the page
   * flow, never an inner scroll pane (#2952).
   */
  quoteSelectField: {
    ...LIVE_BODY_FONT,
    ...LIVE_BODY_INSET,
    color: colors.paper.ink,
    textAlignVertical: 'top',
    // The rule is always laid out so lighting it on focus never shifts the text.
    borderLeftWidth: PREVIEW_STRIPE_WIDTH,
    borderLeftColor: 'transparent',
  },
  /**
   * The field's focus signal, standing in for the browser ring
   * ``writingFieldFocus`` removes: the same terracotta rule the preview card
   * wears, lit while the field holds focus so a keyboard reader selecting
   * with Shift and the arrow keys can see where they are.
   */
  quoteSelectFieldFocused: {
    borderLeftColor: accent.primary,
  },
  /**
   * The footer under the field — the preview and Cancel (plus Promote and the
   * empty-tap hint under the footer placement) — on an opaque paper plate so
   * the body reads cleanly beneath it when ``pinnedFooterStyle`` holds it at
   * the foot of the viewport.
   */
  quoteSelectFooter: {
    backgroundColor: colors.paper.background,
    paddingBottom: FLOATING_FOOTER_INSET,
  },
  /** Warm guiding line above the field: how to select a passage to promote. */
  quoteSelectInstruction: {
    ...editorialType.note,
    color: colors.paper.inkSoft,
    paddingBottom: spacing(1),
  },
  /** Highlighted card echoing the chosen passage back before it is promoted. */
  quoteSelectPreview: {
    backgroundColor: colors.paper.quoteHighlight,
    borderRadius: BORDER_RADIUS.md,
    borderLeftWidth: PREVIEW_STRIPE_WIDTH,
    borderLeftColor: accent.primary,
    padding: SPACING.md,
    marginTop: spacing(1),
  },
  quoteSelectPreviewText: {
    ...editorialType.note,
    color: colors.paper.ink,
  },
  /**
   * The floating placement's footer row (#3134): the one-line echo and Cancel
   * side by side on one centre line. Kept to a single touch-target-tall row so
   * the pinned plate stays under the floating pill's lift
   * (``RESONANCE_BUTTON_CLEARANCE``) and the two never overlap.
   */
  quoteSelectFooterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.md,
    paddingTop: FLOATING_FOOTER_INSET,
  },
  /** The band the floating pill rides in at the text's end: see ``FLOATING_PILL_RESERVE``. */
  quoteSelectPillReserve: {
    height: FLOATING_PILL_RESERVE,
  },
  /** Holds Cancel on the row's trailing edge before any passage is chosen. */
  quoteSelectFooterSpacer: {
    flex: 1,
  },
  /** The echo inside that row: it takes the free width and a slimmer inset, one line tall. */
  quoteSelectPreviewInline: {
    flex: 1,
    marginTop: 0,
    paddingVertical: SPACING.sm,
  },
  /** Cancel's label in that row: the action face, centred on the row rather than dropped below it. */
  quoteSelectCancelInline: {
    ...editorialType.action,
    color: accent.primary,
  },
  /** Warm (not alarming) nudge shown when confirm is tapped with no selection. */
  quoteSelectHint: {
    ...editorialType.note,
    color: colors.paper.inkSoft,
    paddingTop: spacing(1),
  },
  /** Quiet in-flight line shown under the body while a promote POST is pending. */
  promotionInflight: {
    ...editorialType.note,
    color: colors.paper.inkSoft,
    paddingTop: spacing(1),
  },
  /** Transient success confirmation ("Promoted") after a span is raised. */
  promotionSuccess: {
    ...editorialType.note,
    color: colors.successText,
    paddingTop: spacing(1),
  },
  /** Legible (note-sized) error notice for a failed promote/remove. */
  promotionErrorText: {
    ...editorialType.note,
    color: colors.danger,
    paddingTop: spacing(1),
  },
  /** A promote notice set on a card that pads it itself (a chapter's floating notice, #3660). */
  promotionFlush: {
    paddingTop: 0,
  },
  /** Anchored card revealed beside a tapped promoted span, offering removal. */
  promotionRemoveCard: {
    backgroundColor: colors.paper.background,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.paper.hairline,
    borderRadius: BORDER_RADIUS.md,
    padding: SPACING.md,
    marginTop: spacing(1),
  },
  /** Echo of the tapped quote's text inside the remove card. */
  promotionRemoveQuote: {
    ...editorialType.note,
    color: colors.paper.inkSoft,
    fontStyle: 'italic',
    paddingBottom: spacing(1),
  },
  /** Privacy tier chooser block above the growing body. */
  privacyTierControl: {
    paddingBottom: spacing(1),
  },
  privacyTierRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: SPACING.xs,
  },
  /** Each tier option; both min dims hold the touch target at the 44dp floor. */
  privacyTierOption: {
    flexGrow: 1,
    flexShrink: 0,
    flexBasis: 'auto',
    maxWidth: '100%',
    minHeight: touchTarget.minimum,
    minWidth: touchTarget.minimum,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: SPACING.sm,
    borderRadius: BORDER_RADIUS.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.paper.hairline,
  },
  privacyTierOptionSelected: {
    backgroundColor: colors.paper.anchorHighlight,
    borderColor: colors.paper.inkSoft,
  },
  privacyTierLabel: {
    ...editorialType.action,
    color: colors.paper.inkSoft,
    flexShrink: 1,
    maxWidth: '100%',
    textAlign: 'center',
  },
  privacyTierLabelSelected: {
    color: colors.paper.ink,
  },
  privacyTierExplainer: {
    ...editorialType.caption,
    color: colors.paper.inkSoft,
    paddingTop: spacing(1),
  },
  /** Reason line shown beside the disabled resonance button for intimate entries. */
  privacyResonanceReason: {
    ...editorialType.caption,
    color: colors.paper.inkSoft,
    textAlign: 'center',
    paddingHorizontal: SPACING.xl,
    paddingBottom: SPACING.sm,
  },
  /**
   * Keep the privacy caption and the resonance action together at the foot of
   * the marginalia, in both modes and at every width (#3004).
   */
  marginResonanceControls: {
    marginTop: 'auto',
    alignItems: 'center',
    paddingTop: SPACING.xl,
  },
  /** A dormant margin affordance contributes no phantom gap to the note stream. */
  marginResonanceControlsHidden: {
    height: 0,
    overflow: 'hidden',
  },
  /** Optional chord (Aspect) tagging block above the growing body. */
  aspectChordControl: {
    paddingBottom: spacing(1),
  },
  /**
   * The collapsed, declinable trigger that reveals the Aspect chips, framed
   * like the page's text fields (the same border, radius, height and inset
   * ``TextField`` uses) so the invitation reads as the field it names rather
   * than a line floating between the privacy control and the title (#2949).
   */
  aspectChordTrigger: {
    minHeight: touchTarget.minimum,
    justifyContent: 'center',
    paddingHorizontal: SPACING.md,
    borderWidth: 1,
    borderColor: colors.paper.hairline,
    borderRadius: BORDER_RADIUS.md,
    backgroundColor: colors.paper.background,
  },
  aspectChordTriggerLabel: {
    ...editorialType.action,
    color: colors.paper.inkSoft,
  },
  /** The untagged trigger's invitation, set as a placeholder: muted, not soft. */
  aspectChordTriggerPlaceholder: {
    ...editorialType.action,
    color: ink.muted,
  },
  /** Section label above a row of Aspect chips (primary / secondary). */
  aspectChordSectionLabel: {
    ...editorialType.caption,
    color: colors.paper.inkSoft,
    paddingTop: spacing(1),
  },
  /** Wrapping row of Aspect chips. */
  aspectChordRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: SPACING.xs,
  },
  /**
   * A voice of the chord that has been chosen, folded onto one line: its label,
   * the chosen chip, and the affordance that reopens the row. Folding is what
   * keeps a named chord from holding nineteen chips open in the writing column.
   */
  aspectChordChosenRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: SPACING.xs,
  },
  /** A single Aspect chip; min dims hold the 44dp touch-target floor. */
  aspectChordChip: {
    minHeight: touchTarget.minimum,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: SPACING.sm,
    borderRadius: BORDER_RADIUS.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.paper.hairline,
  },
  /**
   * The chosen chip. Its fill is this stage's own colour, applied at render from
   * the shared palette, so only the ink border it gains lives here.
   */
  aspectChordChipSelected: {
    borderColor: colors.paper.ink,
  },
  aspectChordChipLabel: {
    ...editorialType.action,
    color: colors.paper.inkSoft,
  },
  /** Row holding the chord-level affordances (Clear, Collapse) on one line. */
  aspectChordActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.md,
  },
  /** A chord affordance: Clear, Collapse, or a row's Change. 44dp touch floor. */
  aspectChordAction: {
    minHeight: touchTarget.minimum,
    justifyContent: 'center',
    paddingHorizontal: SPACING.sm,
  },
  aspectChordActionLabel: {
    ...editorialType.action,
    color: colors.paper.inkSoft,
  },
});

export default styles;

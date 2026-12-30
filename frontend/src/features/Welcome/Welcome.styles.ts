import { StyleSheet } from 'react-native';

import {
  BORDER_RADIUS,
  SPACING,
  accent,
  editorialType,
  onShowcase,
  rhythm,
  showcase,
  surface,
  touchTarget,
} from '@/design/tokens';

/** A pillar's icon wears the ink of the name beside it. */
export const PILLAR_ICON_COLOR = onShowcase.primary;

/** Token-only styles for the program welcome (#836). */
export const welcomeStyles = StyleSheet.create({
  ground: {
    flex: 1,
    backgroundColor: surface.canvas,
  },
  /**
   * The walkthrough's own column, centred inside the ground. Its width is set
   * from ``useResponsive().contentWidth`` -- the same cap the rest of the app
   * reads content at -- so a laptop browser gets symmetric margins instead of
   * an edge-to-edge intro. Below the cap it equals the viewport, so a phone is
   * unchanged. Every page-stride calculation measures this column, not the
   * window, which is what keeps paging landing on panel boundaries.
   */
  column: {
    flex: 1,
    alignSelf: 'center',
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    paddingHorizontal: rhythm.screenPaddingH,
    paddingTop: rhythm.screenPaddingTop,
  },
  skip: {
    minHeight: touchTarget.minimum,
    minWidth: touchTarget.minimum,
    paddingHorizontal: SPACING.md,
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  skipLabel: {
    ...editorialType.action,
    color: accent.primary,
  },
  panel: {
    flex: 1,
  },
  // Centre cards when they fit; let their content grow and scroll when they do not.
  panelContent: {
    flexGrow: 1,
    paddingVertical: rhythm.blockGap,
    paddingHorizontal: rhythm.screenPaddingH,
    justifyContent: 'center',
  },
  hero: {
    gap: rhythm.blockGap,
  },
  eyebrow: {
    ...editorialType.caption,
    color: onShowcase.muted,
    textTransform: 'uppercase',
    letterSpacing: 1,
  },
  title: {
    ...editorialType.display,
    color: onShowcase.primary,
  },
  body: {
    ...editorialType.body,
    color: onShowcase.soft,
  },
  note: {
    ...editorialType.caption,
    color: onShowcase.muted,
    marginTop: rhythm.blockGap,
  },
  pillars: {
    gap: rhythm.blockGap,
    marginTop: rhythm.blockGap,
  },
  pillarRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.md,
    minHeight: touchTarget.minimum,
  },
  pillarName: {
    ...editorialType.body,
    color: onShowcase.primary,
  },
  footer: {
    paddingHorizontal: rhythm.screenPaddingH,
    paddingBottom: rhythm.heroPaddingV,
    gap: rhythm.blockGap,
  },
  dots: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: SPACING.sm,
  },
  dot: {
    width: SPACING.sm,
    height: SPACING.sm,
    borderRadius: BORDER_RADIUS.circle,
    backgroundColor: surface.hairline,
  },
  dotActive: {
    backgroundColor: accent.primary,
  },
  nextButton: {
    minHeight: touchTarget.minimum,
    borderRadius: BORDER_RADIUS.md,
    backgroundColor: showcase.canvas,
    alignItems: 'center',
    justifyContent: 'center',
  },
  nextLabel: {
    ...editorialType.body,
    color: onShowcase.primary,
  },
});

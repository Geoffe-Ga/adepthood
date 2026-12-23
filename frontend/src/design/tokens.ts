/**
 * Single source of truth for all design tokens.
 *
 * Every color, spacing value, radius, shadow, and typography scale in the app
 * should be imported from this module. Do not define design constants elsewhere.
 */

import { Platform, type TextStyle, type ViewStyle } from 'react-native';

// ---------------------------------------------------------------------------
// Colors
// ---------------------------------------------------------------------------

export const colors = {
  primary: '#1a1910',
  secondary: '#413d2f',
  success: '#535c46',
  warning: '#6c6b63',
  danger: '#7b3f30',
  // Slate-grey replacing #8c8c8c which fell at 3.07:1 against #f8f8f8 --
  // below WCAG 2.1 AA 4.5:1 for normal text (BUG-FE-UI-001). 4.93:1
  // brings the token over the threshold for body copy, captions, and
  // disabled-but-discernible UI states.
  neutral: '#6e6e6e',

  background: {
    primary: '#f8f8f8',
    card: '#ffffff',
    accent: '#f0f0f0',
  },

  text: {
    // WCAG 2.1 AA contrast ratios assume a primary background of #f8f8f8.
    //   primary     #333 / #f8f8f8 = 11.49 — pass AAA
    //   secondary   #666 / #f8f8f8 = 5.41  — pass AA normal, fail AAA
    //   tertiary    #999 / #f8f8f8 = 2.91  — fails AA normal (OK for large)
    //   light       #fff / dark BG — case-by-case
    // BUG-FRONTEND-INFRA-025: ``secondaryAccessible`` is the token to prefer
    // for body copy that needs AAA; legacy ``secondary`` remains for large
    // headings where AAA isn't required and the softer hue reads nicer.
    primary: '#333333',
    secondary: '#666666',
    secondaryAccessible: '#555555', // 7.02:1 on #f8f8f8 — AAA normal text
    tertiary: '#999999',
    tertiaryAccessible: '#707070', // 5.25:1 on #f8f8f8 — AA normal text
    light: '#ffffff',
  },

  mystical: {
    glowLight: 'rgba(255, 255, 255, 0.2)',
    glowPurple: 'rgba(103, 58, 183, 0.15)',
    overlay: 'rgba(0, 0, 0, 0.5)',
    transparentLight: 'rgba(255, 255, 255, 0.7)',
  },

  // Goal-tier palette — "Candle & Ink". A warm, literary analogous arc
  // (brass → terracotta → garnet) that deepens in saturation and value
  // toward the more ambitious tier, so Low → Clear → Stretch reads as a
  // single coherent progression rather than three unrelated earth tones.
  // Replaces the muted aptitude.guru swatches (#bc845d / #807f66 / #b0ae91),
  // whose middle tier was darker than both neighbors and so broke the
  // visual ordering.
  tier: {
    // Low brass darkened from #c9a66b to clear WCAG 2.1 SC 1.4.11 (3:1 for
    // graphical objects): #b08d40 is ~3.1:1 on white vs the prior ~2.3:1.
    low: '#b08d40', // warm old-gold / brass
    clear: '#be6e46', // terracotta / sienna
    stretch: '#8c3b2e', // deep garnet / ember
    default: '#dad9d4',
  },

  // Medal palette for the Map goal badges — deliberately the classic
  // bronze/silver/gold (distinct from the `tier` palette above, which is the
  // app's literary earth-tone arc). Keyed by goal tier: low→bronze, clear→silver,
  // stretch→gold.
  medal: {
    bronze: '#cd7f32',
    silver: '#c0c0c0',
    gold: '#ffd700',
  },

  // Goal-tier star markers are tier-agnostic greyscale: a darkish-grey outline
  // while the tier is unmet, then a greyscale gradient fill with a white border
  // glow once the tier is achieved.
  starMarker: {
    outline: '#555555', // darkish-grey outline (unmet) — AAA on #f8f8f8
    gradientFrom: '#9c9c9c', // light end of the met greyscale fill
    gradientTo: '#3a3a3a', // dark end of the met greyscale fill
    glow: '#ffffff', // white border glow on the met star
  },

  // Surface variants for destructive + success banners. ``danger`` above is
  // the button-fill swatch; these are the softer banner/card treatments.
  destructive: {
    background: '#f8e0e0',
    border: '#e58a8a',
    text: '#b12828',
  },
  successText: '#2e7d32',

  border: '#ddd',
  // Hairline separator between stacked rows/sections. Same value as
  // ``background.accent`` (which it replaced as a divider colour) — a clearer
  // name so a ``borderBottomColor`` reads as a divider, not a reused background.
  separator: '#f0f0f0',

  /**
   * Bevel palette for recessed (sunken) controls. React Native has no
   * portable ``box-shadow: inset`` primitive, so depth is conveyed via the
   * classic two-tone bevel: a darker edge along the top + left of the
   * surface and a lighter edge along the bottom + right reads as a
   * depression. Used by the goal-target editor's input field; pair with
   * ``shadows.small`` on the saved-state chip for the convex counterpart.
   * Dark-mode equivalents will live alongside the warm dark surface tokens
   * (``surfaceDark``) when the editor adopts that theme.
   */
  bevel: {
    recessedSurface: '#e9e9e9',
    edgeDark: '#bcbcbc',
    edgeLight: '#ffffff',
  },

  /**
   * Warm editorial palette for the journal-resonance surface only. A paper-like
   * off-white ground with dark ink, a faint rule, and a soft anchor highlight.
   * Contrast on the primary ground (#faf6ef):
   *   ink     #2b2620 = 13.9:1 — AAA
   *   inkSoft #5a5046 =  7.3:1 — AAA
   * The anchor highlight is a background wash (text keeps its own ink colour).
   */
  paper: {
    background: '#faf6ef',
    backgroundAlt: '#f3ecdf',
    // The deeper, warmer "desk" the writing sheet floats above — a step darker
    // than `background` so the lighter sheet reads as lifted (the warm
    // `paperShadow` below carries the rest of the depth cue).
    desk: '#e7dcc8',
    // Faint lit edge for the lifted sheet — slightly lighter than `hairline` so
    // the sheet border reads as a paper edge, not a divider.
    sheetEdge: '#efe7d8',
    ink: '#2b2620',
    inkSoft: '#5a5046',
    hairline: '#e3dccd',
    anchorHighlight: '#f0e3c2',
    // Promoted-quote wash — a warm apricot/blush, deliberately rosier than the
    // golden ``anchorHighlight`` so a promoted span reads as a distinct gesture
    // from a margin-note anchor. Ink (#2b2620) on it clears WCAG AA (~11.5:1).
    quoteHighlight: '#f7ddcb',
    // The writer's own ``==highlight==`` mark -- candle yellow, so it is not
    // mistaken for either anchor wash above, nor lost on a quote block's
    // ``backgroundAlt``. Ink 12.2:1, inkSoft 6.4:1, accent.strong 5.4:1 on it.
    textHighlight: '#f6e9a8',
  },

  /**
   * The Course's Blissy Meditation table, in the author's own colors: one tint
   * for each strand of the wave drawn beside it. ``ink.primary`` clears WCAG AA
   * on every tint and ``onHeader`` on ``header``. The tint repeats what each
   * row already says in words, so nothing is told by color alone.
   */
  blissyTable: {
    header: '#666666',
    onHeader: '#ffffff',
    steadyState: '#e2d5b8',
    breathCycle: '#cfe2f3',
    intervention: '#a2c4c9',
    interventionAlternate: '#819ca0',
    restoration: '#d0e0e3',
  },

  /**
   * Subtle accent per margin-note kind. Used for the kind dot / rule beside a
   * note; each clears AA as text on the paper ground (>= 4.5:1 on #faf6ef).
   */
  marginalia: {
    theme: '#8a6a2f',
    connection: '#4f6173',
    symbol: '#7a4f63',
  },
} as const;

// ---------------------------------------------------------------------------
// Stage colors — maps stage name → hex color used across Habits and Map
// ---------------------------------------------------------------------------

export const STAGE_COLORS: Record<string, string> = {
  Beige: '#d8cbb8',
  Purple: '#a093c6',
  Red: '#cc5b5b',
  Blue: '#6fa3d3',
  Orange: '#f29f67',
  Green: '#6fcf97',
  Yellow: '#f2e96d',
  Teal: '#50c9c3',
  Ultraviolet: '#8e44ad',
  'Clear Light': '#ffffff',
};

/**
 * The ten Spiral colour names in stage order: the frontend's single offline
 * stage -> colour-name fallback (#2666).
 *
 * The served stage is the source -- ``GET /stages`` returns each row's
 * ``spiral_dynamics_color`` from the ``coursestage`` table -- so read a stage's
 * colour name through ``store/stageColorName.ts``, which takes the served value
 * first and comes here only when no served row is in hand (offline, before the
 * stages load, or on a surface that never loads them). Pinned to the generated
 * ``backend/src/curriculum/stage_correspondence.json`` by
 * ``constants/__tests__/stageOntologyDrift.test.ts``, and kept the only list of
 * its kind by ``features/Map/__tests__/stageCanonDrift.test.ts``.
 */
export const STAGE_ORDER = [
  'Beige',
  'Purple',
  'Red',
  'Blue',
  'Orange',
  'Green',
  'Yellow',
  'Teal',
  'Ultraviolet',
  'Clear Light',
] as const;

/** One of the ten Spiral colour names. */
export type StageColorName = (typeof STAGE_ORDER)[number];

// Pre-rename Spiral-Dynamics name for stage 8, mapped to its canonical name so
// a server still on the old dataset resolves to the Teal hex and swatch rather
// than a neutral fallback. The one alias table: every colour-name reader goes
// through ``canonicalStageColorName``.
const LEGACY_STAGE_ALIASES: Readonly<Record<string, StageColorName>> = Object.freeze({
  Turquoise: 'Teal',
});

/** A served colour name in its canonical spelling: a legacy alias becomes its current name. */
export const canonicalStageColorName = (spiralColor: string): string =>
  LEGACY_STAGE_ALIASES[spiralColor] ?? spiralColor;

/**
 * Resolve a Spiral-Dynamics color name to its hex value, falling back to the
 * neutral gray when the name is missing or unrecognized. This is the single
 * resolution used across the Course stage cover, progress bar, and pill
 * selector — keep it here so the fallback can never silently diverge.
 */
export const resolveStageColor = (spiralColor: string | undefined): string => {
  if (!spiralColor) {
    return colors.neutral;
  }
  return STAGE_COLORS[canonicalStageColorName(spiralColor)] ?? colors.neutral;
};

/** How far each channel is pushed from the gray point when brightening. */
const SATURATION_BOOST = 1.7;

const clampChannel = (value: number): number => Math.min(255, Math.max(0, Math.round(value)));

const parseHexRgb = (hex: string): [number, number, number] | null => {
  const match = /^#([\da-f]{6})$/i.exec(hex);
  if (!match) return null;
  const digits = match[1]!;
  return [
    Number.parseInt(digits.slice(0, 2), 16),
    Number.parseInt(digits.slice(2, 4), 16),
    Number.parseInt(digits.slice(4, 6), 16),
  ];
};

const toHexColor = (r: number, g: number, b: number): string =>
  `#${[r, g, b].map((v) => clampChannel(v).toString(16).padStart(2, '0')).join('')}`;

/**
 * Return a more vivid shade of a hex color by pushing each channel away
 * from the color's gray point. Used for the goal-met progress bar so the
 * victory state is a brighter version of the habit's own stage color
 * rather than a flat gold. Achromatic inputs (e.g. the white "Clear Light"
 * stage) have no hue to intensify and are returned unchanged; inputs that
 * are not 6-digit hex are likewise passed through untouched.
 */
export const brightenColor = (hex: string): string => {
  const rgb = parseHexRgb(hex);
  if (!rgb) return hex;
  const [r, g, b] = rgb;
  const gray = (r + g + b) / 3;
  return toHexColor(
    gray + (r - gray) * SATURATION_BOOST,
    gray + (g - gray) * SATURATION_BOOST,
    gray + (b - gray) * SATURATION_BOOST,
  );
};

/**
 * Alpha-composite a foreground hex over a background hex at the given weight:
 * each channel becomes fg*weight + bg*(1-weight). Used to bake a stage pill's
 * dimming into its fill color so the glyph can stay full-opacity while the
 * effective contrast is computed against the flattened result. Weight 1 returns
 * the foreground and weight 0 the background. Either input failing to parse as
 * 6-digit hex returns the foreground unchanged (mirrors brightenColor).
 */
export const mixColors = (fgHex: string, bgHex: string, weight: number): string => {
  const fg = parseHexRgb(fgHex);
  const bg = parseHexRgb(bgHex);
  if (!fg || !bg) return fgHex;
  return toHexColor(
    fg[0] * weight + bg[0] * (1 - weight),
    fg[1] * weight + bg[1] * (1 - weight),
    fg[2] * weight + bg[2] * (1 - weight),
  );
};

/** Black glyph foreground, chosen when it out-contrasts white on a fill. */
export const GLYPH_ON_LIGHT_FILL = '#000000';

/** White glyph foreground, chosen when it out-contrasts black on a fill. */
export const GLYPH_ON_DARK_FILL = '#ffffff';

/** Threshold below which an sRGB channel linearizes as a plain scaled value. */
const SRGB_LINEAR_THRESHOLD = 0.03928;
/** Divisor applied to channels at or below the linear threshold. */
const SRGB_LINEAR_DIVISOR = 12.92;
/** Offset folded into the gamma expansion of above-threshold channels. */
const SRGB_GAMMA_OFFSET = 0.055;
/** Scale applied inside the gamma expansion of above-threshold channels. */
const SRGB_GAMMA_SCALE = 1.055;
/** Exponent of the sRGB gamma expansion. */
const SRGB_GAMMA_EXPONENT = 2.4;
/** Per-channel luminance weights (Rec. 709) for relative luminance. */
const LUMINANCE_WEIGHTS = { r: 0.2126, g: 0.7152, b: 0.0722 };
/** Additive term that keeps the WCAG contrast ratio finite near black. */
const CONTRAST_FLARE = 0.05;

/** Linearize a single 0-255 sRGB channel per the WCAG definition. */
const linearizeChannel = (channel: number): number => {
  const x = channel / 255;
  return x <= SRGB_LINEAR_THRESHOLD
    ? x / SRGB_LINEAR_DIVISOR
    : ((x + SRGB_GAMMA_OFFSET) / SRGB_GAMMA_SCALE) ** SRGB_GAMMA_EXPONENT;
};

/** WCAG relative luminance of an [r, g, b] triple. */
const relativeLuminance = ([r, g, b]: [number, number, number]): number =>
  LUMINANCE_WEIGHTS.r * linearizeChannel(r) +
  LUMINANCE_WEIGHTS.g * linearizeChannel(g) +
  LUMINANCE_WEIGHTS.b * linearizeChannel(b);

/** WCAG contrast ratio between two relative luminances. */
const contrastRatio = (a: number, b: number): number => {
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  return (hi + CONTRAST_FLARE) / (lo + CONTRAST_FLARE);
};

/**
 * Pick a maximal-contrast dark or light glyph foreground for a given fill so
 * the glyph clears WCAG AA (>= 4.5:1) on every Spiral-Dynamics stage color --
 * including near-white fills like "Clear Light" where a canvas-tinted glyph is
 * effectively invisible. This reproduces the black/white on-fill decision
 * already made by the Practice frequency palette
 * (features/Practice/data/colorPalette.ts) rather than adding a second
 * stage-to-text palette. Unparseable hex falls back to the dark-fill glyph.
 */
export const readableGlyphOn = (fillHex: string): string => {
  const rgb = parseHexRgb(fillHex);
  if (!rgb) return GLYPH_ON_DARK_FILL;
  const fillLuminance = relativeLuminance(rgb);
  const blackLuminance = relativeLuminance([0, 0, 0]);
  const whiteLuminance = relativeLuminance([255, 255, 255]);
  const blackContrast = contrastRatio(blackLuminance, fillLuminance);
  const whiteContrast = contrastRatio(whiteLuminance, fillLuminance);
  return blackContrast >= whiteContrast ? GLYPH_ON_LIGHT_FILL : GLYPH_ON_DARK_FILL;
};

// ---------------------------------------------------------------------------
// Spacing
// ---------------------------------------------------------------------------

const BASE_SPACING = 8;

/** Fluid spacing function: returns `n * 8 * scale`. */
export const spacing = (n: number, scale = 1): number => n * BASE_SPACING * scale;

/** Named spacing constants for static layouts. */
export const SPACING = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 30,
  // Vertical button padding -- 1px taller than ``md`` so a primary
  // button visually anchors over the surrounding text without
  // promoting to ``lg`` density everywhere.  Used by the auth
  // screens (Login, Signup, Forgot, Reset, CancelReset) for parity.
  buttonV: 14,
} as const;

/**
 * Editorial screen rhythm (#825) — the single source of screen padding + section
 * gaps so every screen inherits Habits' composed feel. Derived from ``spacing``
 * (8px base); consumed by the layout primitives (ScreenScaffold / ScreenHeader /
 * EditorialSection).
 */
export const rhythm = {
  screenPaddingH: spacing(2), // 16 — horizontal page gutter
  screenPaddingTop: spacing(2), // 16 — top padding under the safe area
  sectionGap: spacing(3), // 24 — between editorial sections
  blockGap: spacing(1.5), // 12 — between blocks within a section
  heroPaddingV: spacing(3), // 24 — vertical breathing room around a screen header
  bottomFadeHeight: spacing(8), // 64 — height of the BottomFade veil that dissolves a scroller's bottom edge into the canvas ground
} as const;

// ---------------------------------------------------------------------------
// Motion — shared durations + distance for the app-wide entrance/feedback
// vocabulary. Every consumer gates on ``useReducedMotion`` and falls back to the
// resting state, so this polish never costs accessibility.
// ---------------------------------------------------------------------------

export const motion = {
  fast: 90, // ms — press / quick feedback
  base: 220, // ms — entrance fade + settle, celebration pulse
  threshold: 400, // ms — the light->dark ground fade as the Practice player gains focus, and the in-place Practice | Catalog cross-fade
  settleY: 6, // px — the small upward translate an element settles from
} as const;

// ---------------------------------------------------------------------------
// Border radius
// ---------------------------------------------------------------------------

/** Core radius values (used by DesignSystem consumers). */
export const radius = {
  sm: 4,
  md: 8,
  lg: 16,
} as const;

/** Extended radius scale for Habits UI components. */
export const BORDER_RADIUS = {
  xs: 2,
  sm: 4,
  md: 8,
  lg: 12,
  xl: 15,
  xxl: 30,
  circle: 9999,
} as const;

// ---------------------------------------------------------------------------
// Shadows
// ---------------------------------------------------------------------------

export const shadows = {
  small: {
    shadowColor: colors.paper.ink,
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.1,
    shadowRadius: 2,
    elevation: 2,
  },
  medium: {
    shadowColor: colors.paper.ink,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 3,
    elevation: 3,
  },
  large: {
    shadowColor: colors.paper.ink,
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.2,
    shadowRadius: 4,
    elevation: 5,
  },
} as const;

// ---------------------------------------------------------------------------
// Typography
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Touch targets (BUG-FE-UI-002 / BUG-FE-UI-003)
// ---------------------------------------------------------------------------

/**
 * Minimum interactive surface size in dp.  WCAG 2.5.5 (Level AAA) and
 * Apple HIG / Material both put the floor at 44 dp; anything smaller
 * is a failure for users with motor impairments and inflates the
 * mistap rate on small phones across the board.  Shared primitives
 * (Button, IconButton, TouchableOpacity wrappers) MUST size their
 * hit-area to at least this value -- via ``minWidth`` /
 * ``minHeight`` on the touchable, or ``hitSlop`` when visual size
 * cannot grow.
 */
export const touchTarget = {
  minimum: 44,
} as const;

/** Habit-tile density in spacing UNITS (fed to `spacing(n, scale)`), not px. */
export const tileDensity = { paddingV: 0.5, barGap: 0.5 } as const;

export const breakpoints = { xs: 0, sm: 360, md: 600, lg: 900, xl: 1200 } as const;

/** Responsive font sizes based on viewport width. */
export const typography = (width: number) => {
  const base =
    width < breakpoints.sm
      ? 14
      : width < breakpoints.md
        ? 16
        : width < breakpoints.lg
          ? 18
          : width < breakpoints.xl
            ? 20
            : 22;
  return {
    title: base * 1.4,
    body: base,
    caption: base * 0.8,
  } as const;
};

// ---------------------------------------------------------------------------
// Editorial / journal-resonance tokens (additive — journal surface only)
// ---------------------------------------------------------------------------

/**
 * Layout metrics for the two-column journal page (writing column + margin
 * notes). ``marginColumnWidth`` is the fixed gutter the margin notes occupy;
 * ``pageMaxWidth`` keeps the reading measure comfortable on tablets.
 */
export const journalLayout = {
  marginColumnWidth: 220,
  pageHorizontalPadding: 24,
  pageMaxWidth: 680,
  marginNoteGap: 16,
} as const;

/**
 * Shared reading-measure cap for full-width app screens. Derived from the
 * journal page's writing column plus its margin-notes gutter so every scaffolded
 * surface settles on the same comfortable measure on tablets and wide web,
 * instead of stretching content edge-to-edge. Kept as a derivation (not a bare
 * literal) so the cap tracks the journal metrics it is anchored to.
 */
export const contentLayout = {
  maxWidth: journalLayout.pageMaxWidth + journalLayout.marginColumnWidth,
} as const;

/**
 * The reading margin as a style: full width on a phone, held to the shared cap
 * and centred on anything wider, so text, fields and buttons never run the
 * width of a laptop. Screens and bottom sheets spread this (or wrap in
 * ``ContentContainer``, which is built on it). It sets ``width``, so inset it
 * with padding: a horizontal margin beside it would overflow a phone.
 */
export const contentColumn = {
  width: '100%',
  maxWidth: contentLayout.maxWidth,
  alignSelf: 'center',
} as const;

/** The same margin for a centred dialog card, at the journal page's own width. */
export const dialogColumn = {
  ...contentColumn,
  maxWidth: journalLayout.pageMaxWidth,
} as const;

/**
 * Warm, long-form serif typography for the journal surface. Uses the platform
 * serif stack (no bundled font asset): Georgia on iOS, the system ``serif``
 * family on Android, and a CSS-style stack on web. Line-heights are generous
 * (~1.6 on body) for a calm reading rhythm.
 *
 * Resolved from ``Platform.OS`` (not ``Platform.select``) at module load: this
 * file is imported app-wide, and the repo's hand-rolled ``react-native`` test
 * mocks expose ``Platform.OS`` but not ``Platform.select`` — keeping the tokens
 * module loadable under every mock.
 */
const serifByPlatform: Record<string, string> = {
  ios: 'Georgia',
  android: 'serif',
};
const serifStack = serifByPlatform[Platform.OS] ?? 'Georgia, "Times New Roman", serif';

// Clean system sans for chrome/body — no bundled font asset (same IP stance as
// the serif): the platform UI face on iOS, ``sans-serif`` on Android, a CSS
// stack on web. Resolved from ``Platform.OS`` to stay loadable under the repo's
// hand-rolled react-native mocks (see serif note above).
const sansByPlatform: Record<string, string> = {
  ios: 'System',
  android: 'sans-serif',
};
const sansStack =
  sansByPlatform[Platform.OS] ?? '-apple-system, "Segoe UI", Roboto, "Helvetica Neue", sans-serif';

// The platform's fixed-width face, for text a writer marked as code. Resolved
// the same way as the two stacks above.
const monoByPlatform: Record<string, string> = {
  ios: 'Menlo',
  android: 'monospace',
};
const monoStack =
  monoByPlatform[Platform.OS] ?? 'ui-monospace, Menlo, Consolas, "Liberation Mono", monospace';

/**
 * Shared font stacks — the single source of truth for the app's faces. Only
 * platform-system fonts are used; no proprietary/commercial font files are
 * bundled, self-hosted, or embedded (see ``ATTRIBUTION``). ``editorialType``
 * (journal) and the app ``type`` ramp both draw their serif from ``serif``.
 */
export const fonts = {
  serif: serifStack,
  sans: sansStack,
  mono: monoStack,
} as const;

/**
 * WCAG-legibility floor (in dp) for tappable/interactive text. Companion to
 * ``touchTarget``: where ``touchTarget`` is the tap-AREA floor, this is the
 * floor for the text a reader is meant to tap or press, so an interactive label
 * reads as legible chrome rather than a fine-print footnote. The 13px caption
 * face sits below this floor and is metadata-only; interactive labels use
 * ``editorialType.action`` (and the ui button face) at this size instead.
 * Declared above ``editorialType`` and ``uiType`` so both can source it.
 */
export const INTERACTIVE_TEXT_MIN = 16;

export const editorialType = {
  serif: serifStack,
  display: { fontFamily: serifStack, fontSize: 34, lineHeight: 42, fontWeight: '700' as const },
  title: { fontFamily: serifStack, fontSize: 26, lineHeight: 34, fontWeight: '600' as const },
  heading: { fontFamily: serifStack, fontSize: 20, lineHeight: 30, fontWeight: '600' as const },
  body: { fontFamily: serifStack, fontSize: 18, lineHeight: 29, fontWeight: '400' as const },
  note: { fontFamily: serifStack, fontSize: 15, lineHeight: 24, fontWeight: '400' as const },
  caption: { fontFamily: serifStack, fontSize: 13, lineHeight: 20, fontWeight: '400' as const },
  // Interactive/tappable label face — serif to stay editorial, sized to the
  // interactive floor. caption is metadata-only and below the tappable floor.
  action: {
    fontFamily: serifStack,
    fontSize: INTERACTIVE_TEXT_MIN,
    lineHeight: 24,
    fontWeight: '600' as const,
  },
  marginNote: {
    fontFamily: serifStack,
    fontSize: 14,
    lineHeight: 21,
    fontStyle: 'italic' as const,
    fontWeight: '400' as const,
  },
} as const;

// ---------------------------------------------------------------------------
// App-wide editorial type ramp — serif display + clean-sans body (#800)
// ---------------------------------------------------------------------------

/**
 * The cohesive app type system: a serif display/heading face paired with a
 * clean system sans for body/labels (the journal keeps its all-serif
 * ``editorialType`` for long-form reading). Responsive-aware — sizes scale on
 * the same breakpoint base as :func:`typography`, so a phone reads tighter than
 * a tablet. Every face comes from :data:`fonts` (system only — no bundled font).
 */
export const type = (width: number) => {
  const base =
    width < breakpoints.sm
      ? 15
      : width < breakpoints.md
        ? 16
        : width < breakpoints.lg
          ? 17
          : width < breakpoints.xl
            ? 18
            : 19;
  const serif = (size: number, weight: '600' | '700') => ({
    fontFamily: fonts.serif,
    fontSize: size,
    lineHeight: Math.round(size * 1.25),
    fontWeight: weight,
  });
  const sans = (size: number, weight: '400' | '600') => ({
    fontFamily: fonts.sans,
    fontSize: size,
    lineHeight: Math.round(size * 1.5),
    fontWeight: weight,
  });
  return {
    display: serif(Math.round(base * 2.1), '700'),
    title: serif(Math.round(base * 1.6), '600'),
    heading: serif(Math.round(base * 1.25), '600'),
    body: sans(base, '400'),
    label: sans(Math.round(base * 0.9), '600'),
    caption: sans(Math.round(base * 0.8), '400'),
  } as const;
};

// ---------------------------------------------------------------------------
// UI typography — non-editorial chrome (buttons, chips) in the system stack
// ---------------------------------------------------------------------------

/** Typography for interactive chrome, so button/label sizing lives in tokens. */
export const uiType = {
  button: { fontSize: INTERACTIVE_TEXT_MIN, fontWeight: '600' as const },
} as const;

// ---------------------------------------------------------------------------
// Editorial elevation — depth primitives for the floating journal page
// ---------------------------------------------------------------------------

/**
 * Soft, warm, downward shadows for lifting paper surfaces (the journal sheet,
 * shelf cards, margin notes) off the desk ground. Ink-tinted rather than pure
 * black so the lift reads as paper-on-desk, not card-on-glass. iOS/web use the
 * shadow* props; Android uses `elevation`.
 */
export const paperShadow = {
  sheet: {
    shadowColor: colors.paper.ink,
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.14,
    shadowRadius: 18,
    elevation: 6,
  },
  card: {
    shadowColor: colors.paper.ink,
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.1,
    shadowRadius: 8,
    elevation: 3,
  },
} as const;

/** Metrics for the floated journal sheet (the depth issues consume these). */
export const journalSheet = {
  cornerRadius: radius.lg, // rounded top of the lifted sheet
  deskPaddingH: spacing(2), // desk visible left/right of the sheet
  deskPaddingTop: spacing(1.5), // desk visible above the sheet
} as const;

// ---------------------------------------------------------------------------
// Semantic app-wide layer — the "Candle & Ink" warm-editorial language (#798)
// ---------------------------------------------------------------------------

/**
 * App-wide warm grounds. Derived from the existing paper palette so the whole
 * app reads as paper-on-desk rather than flat grey chrome. The legacy
 * ``background``/``surface`` greys remain for un-migrated screens but are no
 * longer the design default.
 */
export const surface = {
  canvas: colors.paper.background, // #faf6ef — the app ground
  raised: '#ffffff', // lifted cards / sheets
  sunken: colors.paper.backgroundAlt, // #f3ecdf — recessed wells
  desk: colors.paper.desk, // #e7dcc8 — the deeper ground a sheet floats above
  hairline: colors.paper.hairline, // #e3dccd — faint warm rule
} as const;

/**
 * Ink scale for text on ``surface.canvas``. Every value clears WCAG AA
 * (>= 4.5:1) on the canvas ground — asserted in ``semanticTokens.test.ts``.
 */
export const ink = {
  primary: colors.paper.ink, // #2b2620 — 13.9:1 (AAA)
  soft: colors.paper.inkSoft, // #5a5046 — 7.3:1 (AAA)
  muted: '#6b6055', // 5.7:1 — captions / placeholders
} as const;

/**
 * Original terracotta / sienna accent, darkened from ``colors.tier.clear``
 * (#be6e46, a graphical-only ~3:1 swatch) so the accent clears AA as text on
 * the canvas. Not any brand's swatch — see ``ATTRIBUTION``.
 */
export const accent = {
  primary: '#a5572f', // 4.9:1 on canvas
  strong: '#8f4a28', // 6.1:1 — pressed / emphasis
  onPrimary: '#ffffff', // light foreground on the accent fill (white on terracotta ~5:1, AA)
} as const;

/** Ordinal magnitude uses one hue; stage colours remain labelled identities. */
export const chart = {
  tier: ['#c98b68', '#a5572f', '#6e3417'],
  dim: '#c9bfae',
  heat: [surface.sunken, '#dfb99e', '#c98b68', '#a5572f', '#6e3417'],
  /** A Metta Return segment (#3746): the Return card's own terracotta. */
  returnArc: colors.tier.clear,
} as const;

/** Shared SVG geometry, in logical pixels; widths come from the containing view. */
export const chartLayout = {
  height: 160,
  axisSpace: 24,
  gap: 2,
  lineWidth: 2,
  hairlineWidth: 1,
  columnMaxWidth: 24,
  columnRadius: 4,
  dotRadius: 4,
  /** A numbered habit marker on a pass ribbon (#3727): room for two digits. */
  markerRadius: 9,
  markerLabelSize: 11,
  /** Clear space between a pass ribbon and its first lane of badges. */
  markerOffset: 4,
  /** Markers crowding one stretch of weeks stack this deep, then are counted. */
  markerLanes: 3,
  /** Dash and gap of the unfilled track, so it never reads as a pale stage block. */
  trackDash: 4,
  /** A canvas outline under a you-are-here line, so it reads on any stage colour. */
  haloWidth: 4,
  plotInset: 8,
  ribbonHeight: 20,
  secondaryRibbonHeight: 6,
  swatchSize: 10,
  labelSize: 13,
} as const;

/**
 * The writing surface's caret.
 *
 * A text field on the paper page has no border of its own, so the caret is the
 * whole focus signal — see ``writingFieldFocus`` below, which removes the one
 * the browser would otherwise draw. That makes findability the requirement: a
 * one-pixel bar wants the emphasis accent's 6.1:1 rather than the 4.9:1 of
 * ``accent.primary``, and the warm hue keeps it inside the Candle & Ink palette
 * instead of the system blue it replaces.
 */
export const writingField = {
  caret: accent.strong,
} as const;

/**
 * Style fragment for every field a writer types prose into.
 *
 * Browsers frame the ``<input>``/``<textarea>`` react-native-web renders in
 * their own focus ring — a blue box that reads as hard chrome bolted onto a
 * sheet of paper. Dropping it hands the focus signal to the caret, which
 * ``caretColor`` then makes unmissable wherever the writer clicks.
 *
 * ``outlineStyle`` and ``caretColor`` are react-native-web CSS passthroughs
 * absent from RN's ``TextStyle`` (the same shape as ``MagnifierLens``'s
 * ``backdropFilter``), so the fragment is typed through a narrowing cast and
 * attached on web only — native draws no focus ring to remove and takes its
 * caret from the ``selectionColor`` / ``cursorColor`` props instead.
 *
 * Resolved from ``Platform.OS`` at module load, like ``serifStack`` above.
 */
export const writingFieldFocus: TextStyle =
  Platform.OS === 'web'
    ? ({ outlineStyle: 'none', caretColor: writingField.caret } as unknown as TextStyle)
    : {};

/**
 * Style fragment for a non-interactive host that receives *programmatic*
 * focus only -- a ``tabIndex={-1}`` View a screen moves focus to on open so a
 * screen reader announces where it landed (the feedback composer's heading,
 * its sent confirmation). Browsers paint their default ``:focus`` outline on
 * such a host exactly as on a control, which reads as a blue box around prose.
 *
 * Apply it to those hosts only, never to a Touchable or TextField: keyboard
 * users still need the ring on every real control. Like ``writingFieldFocus``
 * it is a react-native-web passthrough typed through a narrowing cast and
 * resolved from ``Platform.OS`` at module load; native draws no ring to remove.
 */
export const focusHostStyle: ViewStyle =
  Platform.OS === 'web' ? ({ outlineStyle: 'none' } as unknown as ViewStyle) : {};

/**
 * App-wide warm elevation — the generalisation of ``paperShadow`` beyond the
 * journal. Ink-tinted, downward; iOS/web use the shadow* props, Android uses
 * ``elevation``. ``paperShadow`` stays as-is for the journal's contracts.
 */
export const surfaceShadow = {
  card: {
    shadowColor: colors.paper.ink,
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.1,
    shadowRadius: 8,
    elevation: 3,
  },
  raised: {
    shadowColor: colors.paper.ink,
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.14,
    shadowRadius: 18,
    elevation: 6,
  },
} as const;

// ---------------------------------------------------------------------------
// Warm dark mode — the candlelit counterpart of the light language (#804)
// ---------------------------------------------------------------------------

/**
 * Warm dark grounds — deep umber/charcoal, NOT Material's neutral ``#121212``,
 * so the dark theme reads as candlelit paper rather than a black slab. Mirrors
 * the light ``surface`` shape; ``raised`` is lighter than ``canvas`` (a lifted
 * sheet) and ``desk`` is the deepest ground.
 */
export const surfaceDark = {
  canvas: '#1c1814', // the dark app ground (warm umber)
  raised: '#272019', // lifted cards / sheets — a step lighter
  sunken: '#15110d', // recessed wells — a step darker
  desk: '#120e0b', // the deepest ground a sheet floats above
  hairline: '#3a3026', // faint warm rule on the dark ground
} as const;

/**
 * Warm off-white ink for ``surfaceDark.canvas``. Every value clears WCAG AA
 * (>= 4.5:1) on the dark canvas — asserted in ``semanticTokensDark.test.ts``.
 */
export const inkDark = {
  primary: '#f3ece0', // 15.0:1 (AAA)
  soft: '#cdbfae', // 9.8:1 (AAA)
  muted: '#a89880', // 6.3:1 — captions / placeholders
} as const;

/**
 * Terracotta accent for dark mode — brightened from the light ``accent`` so it
 * clears AA as text on the dark canvas (a dark ground needs a lighter accent).
 */
export const accentDark = {
  primary: '#e0895a', // 6.6:1 on the dark canvas
  strong: '#eaa078', // 8.2:1 — pressed / emphasis
  onPrimary: surfaceDark.canvas, // dark ink foreground on the light dark-mode accent fill (~6.6:1, AA)
} as const;

/**
 * Dark elevation. Shadows read faintly on dark grounds, so the lift leans on a
 * near-black warm shadow at higher opacity plus the same Android elevations.
 */
export const surfaceShadowDark = {
  card: {
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.4,
    shadowRadius: 8,
    elevation: 3,
  },
  raised: {
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.5,
    shadowRadius: 18,
    elevation: 6,
  },
} as const;

// ---------------------------------------------------------------------------
// Showcase surfaces — a warm-dark "designed product" band on a light screen
// ---------------------------------------------------------------------------

/**
 * Deep warm-umber showcase ground for hero moments on an otherwise light screen
 * (Today #828, the Practice player #831, the Course cover #832, the Map
 * celebration #833). An original derivation of the app's own warm ink — a brown
 * umber (red channel above blue), NOT navy and NOT Material's ``#121212``. See
 * ``ATTRIBUTION``.
 */
export const showcase = {
  canvas: '#2a211a', // the umber band ground
  raised: '#352a20', // a lifted step within the band
} as const;

/**
 * Ink for text on ``showcase.canvas``. Every value clears WCAG AA (>= 4.5:1) on
 * the umber ground — asserted in ``showcaseTokens.test.ts``.
 */
export const onShowcase = {
  primary: '#f3ece0', // 13.4:1 — warm off-white
  soft: '#cdbfae', // 8.8:1
  muted: '#a8967c', // 5.5:1 — captions
} as const;

/**
 * Google's brand colours for the "Sign in with Google" button.
 *
 * NOT part of Candle & Ink, and the one set of values in this file that is not
 * Adepthood's own. Google publishes them as mandatory for any app using their
 * identity service, and explicitly prohibits substitutions: a monochrome "G", a
 * recoloured "G", or the standard "G" on any fill other than the ones below.
 * They live here because this file is the audited home for every colour literal
 * in the app and sits beside ``ATTRIBUTION``, which records their provenance —
 * not because they are ours.
 *
 * Do not tune, theme, or harmonise these with the warm palette above. Anything
 * that reaches for them outside the Google sign-in button is a bug.
 * ``features/Auth/components/googleBranding.ts`` composes them, and its tests
 * pin every value against Google's published table.
 */
export const googleBrand = {
  /** Light theme: white fill, grey stroke, near-black text. */
  lightFill: '#FFFFFF',
  lightStroke: '#747775',
  lightText: '#1F1F1F',
  /** Dark theme: near-black fill, lighter grey stroke, off-white text. */
  darkFill: '#131314',
  darkStroke: '#8E918F',
  darkText: '#E3E3E3',
  /** The four colours of the standard "Super G" mark. */
  logoBlue: '#4285F4',
  logoGreen: '#34A853',
  logoYellow: '#FBBC05',
  logoRed: '#EA4335',
} as const;

/**
 * Elevation for a showcase band lifting off a light screen — ink-tinted,
 * downward; iOS/web shadow* props + Android ``elevation``.
 */
export const showcaseShadow = {
  shadowColor: colors.paper.ink,
  shadowOffset: { width: 0, height: 10 },
  shadowOpacity: 0.18,
  shadowRadius: 22,
  elevation: 8,
} as const;

/**
 * Chrome that floats over the page, such as the writing timer's pill: the
 * canvas paper, opaque on every platform, with a hairline edge and a raised
 * surface's lift. The timer and its completion note share this elevation so
 * they read as one floating tool throughout a session. It was once a
 * translucent blurred wash on the web, which let the page
 * text under it read through behind its controls (#3403); floating chrome sits
 * over writing, so nothing beneath it may be legible.
 */
export const floatingChrome = {
  pill: {
    backgroundColor: surface.canvas,
    borderColor: surface.hairline,
    borderWidth: 1,
    ...surfaceShadow.raised,
  },
} as const;

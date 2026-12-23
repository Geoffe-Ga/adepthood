/**
 * The ground each row of a chapter's table is drawn on.
 *
 * Markdown has no way to give a table a color, so the Blissy Meditation table
 * is known by its own words. Should the course reword one, the row falls back
 * to paper and loses nothing but its tint: every meaning is in the words.
 */
import { colors, surface } from '../../design/tokens';

/** The heading band of a table and its ink. */
export interface HeaderTone {
  ground: string;
  /** Undefined keeps the page's own ink. */
  text: string | undefined;
}

interface Strand {
  opensWith: RegExp;
  grounds: readonly [string, ...string[]];
}

const { blissyTable } = colors;

const ROW_STRANDS: readonly Strand[] = [
  { opensWith: /^steady state/iu, grounds: [blissyTable.steadyState] },
  { opensWith: /^breath cycle/iu, grounds: [blissyTable.breathCycle] },
];

/** Known by the heading over the first column, so every row below shares it. */
const TABLE_STRANDS: readonly Strand[] = [
  {
    opensWith: /^when you ["“]wake up["”]/iu,
    grounds: [blissyTable.intervention, blissyTable.interventionAlternate],
  },
  { opensWith: /^restoration to the steady state/iu, grounds: [blissyTable.restoration] },
];

const strandOf = (strands: readonly Strand[], words: string): Strand | undefined =>
  strands.find(({ opensWith }) => opensWith.test(words.trim()));

/** The ground for the row called ``rowHeading`` in the table headed ``corner``. */
export function rowGround(corner: string, rowHeading: string, rowIndex: number): string {
  const strand = strandOf(TABLE_STRANDS, corner) ?? strandOf(ROW_STRANDS, rowHeading);
  if (!strand) return surface.canvas;
  return strand.grounds[rowIndex % strand.grounds.length] ?? strand.grounds[0];
}

/** The heading band: the sheet's grey over a tinted table, paper over any other. */
export function headerTone(corner: string, firstRowHeading: string): HeaderTone {
  return rowGround(corner, firstRowHeading, 0) === surface.canvas
    ? { ground: surface.sunken, text: undefined }
    : { ground: blissyTable.header, text: blissyTable.onHeader };
}

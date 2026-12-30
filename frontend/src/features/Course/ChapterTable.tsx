/**
 * A table inside a chapter, laid out for the room it has.
 *
 * With room for every column it is a table, to the eye and to a screen reader.
 * Without it, a phone would squeeze seven columns into slivers, so each row
 * becomes a card: the row's name on top, then every other cell under the
 * heading its column had. Both layouts are the same words in the same order,
 * row by row. A table of one column is a titled panel at any width.
 */
import React, { useContext, useMemo } from 'react';
import { Platform, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import type { TextStyle } from 'react-native';
import type { ASTNode, RenderRules } from 'react-native-markdown-display';

import { headingProps } from '../Journal/ReadOnlyMarkdownText';

import { placeOf } from './chapterSourceMarks';
import { headerTone, rowGround } from './chapterTableTone';
import { tableTextSizes } from './Course.styles';

import { contentLayout, editorialType, ink, radius, SPACING } from '@/design/tokens';

/** Narrowest a column stays readable, before the reader's own text scaling. */
export const MIN_COLUMN_WIDTH = 100;

/** What the reading sheet keeps either side of the text: its margin and padding. */
const SHEET_INSET = (SPACING.md + SPACING.lg) * 2;

/** Where a card's title sits in the page's outline: under the chapter's sections. */
const CARD_HEADING_LEVEL = 3;

type TableLayout = 'grid' | 'cards' | 'panel';

interface TableShape {
  layout: TableLayout;
  /** The words over each column. */
  headings: readonly string[];
  /** The words that open the first row below the headings. */
  firstRowHeading: string;
}

const TableContext = React.createContext<TableShape>({
  layout: 'grid',
  headings: [],
  firstRowHeading: '',
});

/** Every word under a node, without its Markdown marks. */
export function wordsOf(node: ASTNode | undefined): string {
  if (!node) return '';
  if (node.type === 'softbreak') return ' ';
  return node.content && node.children.length === 0
    ? node.content
    : node.children.map(wordsOf).join('');
}

/** The layout a table of ``columns`` takes in a window this wide. */
export function tableLayout(columns: number, windowWidth: number, fontScale: number): TableLayout {
  if (columns <= 1) return 'panel';
  const room = Math.min(windowWidth, contentLayout.maxWidth) - SHEET_INSET;
  return room >= columns * MIN_COLUMN_WIDTH * fontScale ? 'grid' : 'cards';
}

/** A native card title is read as one phrase; the web reads the heading itself. */
const isNative = (): boolean => Platform.OS !== 'web';

interface ChapterTableProps {
  node: ASTNode;
  children: React.ReactNode;
}

const ChapterTable = ({ node, children }: ChapterTableProps): React.JSX.Element => {
  const { width, fontScale } = useWindowDimensions();
  const [head, body] = node.children;
  const headings = useMemo(() => (head?.children[0]?.children ?? []).map(wordsOf), [head]);
  const firstRowHeading = wordsOf(body?.children[0]?.children[0]);
  const layout = tableLayout(headings.length, width, fontScale);
  const shape = useMemo(
    () => ({ layout, headings, firstRowHeading }),
    [layout, headings, firstRowHeading],
  );
  return (
    <TableContext.Provider value={shape}>
      <View
        testID={`chapter-table-${layout}`}
        role={layout === 'grid' ? 'table' : undefined}
        style={layout === 'cards' ? styles.cards : styles.frame}
      >
        {children}
      </View>
    </TableContext.Provider>
  );
};

interface SectionProps {
  isHead: boolean;
  children: React.ReactNode;
}

const TableSection = ({ isHead, children }: SectionProps): React.JSX.Element | null => {
  const { layout } = useContext(TableContext);
  if (layout === 'grid') return <View role="rowgroup">{children}</View>;
  // On cards each cell carries its own heading, so the row of headings goes.
  if (layout === 'cards' && isHead) return null;
  return <>{children}</>;
};

interface RowProps {
  node: ASTNode;
  isHead: boolean;
  children: React.ReactNode[];
}

const HeadRow = ({ children }: { children: React.ReactNode[] }): React.JSX.Element => {
  const { layout, headings, firstRowHeading } = useContext(TableContext);
  const { ground } = headerTone(headings[0] ?? '', firstRowHeading);
  if (layout === 'panel') {
    return (
      <View
        {...headingProps(CARD_HEADING_LEVEL)}
        accessible={isNative()}
        style={[styles.panelTitle, { backgroundColor: ground }]}
      >
        {children}
      </View>
    );
  }
  return (
    <View role="row" style={[styles.row, { backgroundColor: ground }]}>
      {children}
    </View>
  );
};

/** One row as a card: its name, then each cell under its column's heading. */
const CardRow = ({ node, ground, children }: Omit<RowProps, 'isHead'> & { ground: string }) => {
  const { headings } = useContext(TableContext);
  const [title, ...cells] = children;
  return (
    <View style={[styles.card, { backgroundColor: ground }]} testID="chapter-table-card">
      <View
        {...headingProps(CARD_HEADING_LEVEL)}
        accessible={isNative()}
        style={styles.cardTitle}
        testID="chapter-table-card-title"
      >
        <Text style={styles.eyebrow}>{headings[0]}</Text>
        {title}
      </View>
      <View role="list">
        {cells.map((cell, index) => {
          const source = node.children[index + 1];
          if (!source || wordsOf(source).trim() === '') return null;
          return (
            <View key={source.key} role="listitem" accessible={isNative()} style={styles.cardCell}>
              <Text style={styles.label}>{headings[index + 1]}</Text>
              {cell}
            </View>
          );
        })}
      </View>
    </View>
  );
};

const TableRow = ({ node, isHead, children }: RowProps): React.JSX.Element => {
  const { layout, headings } = useContext(TableContext);
  if (isHead) return <HeadRow>{children}</HeadRow>;
  const ground = rowGround(headings[0] ?? '', wordsOf(node.children[0]), node.index);
  if (layout === 'cards') {
    return (
      <CardRow node={node} ground={ground}>
        {children}
      </CardRow>
    );
  }
  if (layout === 'panel') {
    return <View style={[styles.panelRow, { backgroundColor: ground }]}>{children}</View>;
  }
  return (
    <View role="row" style={[styles.row, { backgroundColor: ground }]}>
      {children}
    </View>
  );
};

/** A first cell written in bold names its row. */
const namesItsRow = (cell: ASTNode): boolean =>
  cell.index === 0 && cell.children[0]?.children[0]?.type === 'strong';

interface CellProps {
  role: 'columnheader' | 'rowheader' | 'cell';
  children: React.ReactNode;
}

const TableCell = ({ role, children }: CellProps): React.JSX.Element => {
  const { layout } = useContext(TableContext);
  if (layout !== 'grid') return <>{children}</>;
  return (
    <View role={role} style={styles.cell}>
      {children}
    </View>
  );
};

interface CellTextProps {
  inHead: boolean;
  /** Whether the words sit in the first column, which names a card. */
  opensRow: boolean;
  /** The style the words inherit from the Markdown around them. */
  inherited: TextStyle;
  /** Where the words were typed, for a passage highlighted on the page (#3661). */
  place: ReturnType<typeof placeOf>;
  children: string;
}

/** A card or a panel has room for a title above its text; a grid has not. */
function textSize(layout: TableLayout, inHead: boolean, opensRow: boolean): TextStyle {
  if (layout === 'grid') return tableTextSizes.grid;
  const isTitle = layout === 'cards' ? opensRow : inHead;
  return isTitle ? tableTextSizes.title : tableTextSizes.text;
}

/** A cell's words, at the size its layout has room for. */
const CellText = ({
  inHead,
  opensRow,
  inherited,
  place,
  children,
}: CellTextProps): React.JSX.Element => {
  const { layout, headings, firstRowHeading } = useContext(TableContext);
  const tone = inHead ? headerTone(headings[0] ?? '', firstRowHeading).text : undefined;
  return (
    <Text
      style={[
        inherited,
        textSize(layout, inHead, opensRow),
        inHead && styles.headText,
        tone !== undefined && { color: tone },
      ]}
      {...place}
    >
      {children}
    </Text>
  );
};

const isInHead = (parents: ASTNode[]): boolean => parents.some(({ type }) => type === 'thead');
const isInFirstCell = (parents: ASTNode[]): boolean =>
  parents.some(({ type, index }) => type === 'td' && index === 0);

/** The reader's rules for every part of a Markdown table. */
export const chapterTableRules: RenderRules = {
  table: (node, children) => (
    <ChapterTable key={node.key} node={node}>
      {children}
    </ChapterTable>
  ),
  thead: (node, children) => (
    <TableSection key={node.key} isHead>
      {children}
    </TableSection>
  ),
  tbody: (node, children) => (
    <TableSection key={node.key} isHead={false}>
      {children}
    </TableSection>
  ),
  tr: (node, children, parents) => (
    <TableRow key={node.key} node={node} isHead={isInHead(parents)}>
      {children}
    </TableRow>
  ),
  th: (node, children) => (
    <TableCell key={node.key} role="columnheader">
      {children}
    </TableCell>
  ),
  td: (node, children) => (
    <TableCell key={node.key} role={namesItsRow(node) ? 'rowheader' : 'cell'}>
      {children}
    </TableCell>
  ),
  text: (node, _children, parents, sheet, inherited: TextStyle = {}) =>
    parents.some(({ type }) => type === 'table') ? (
      <CellText
        key={node.key}
        inHead={isInHead(parents)}
        opensRow={isInFirstCell(parents)}
        inherited={inherited}
        place={placeOf(node)}
      >
        {node.content}
      </CellText>
    ) : (
      <Text key={node.key} style={[inherited, sheet.text]} {...placeOf(node)}>
        {node.content}
      </Text>
    ),
};

const styles = StyleSheet.create({
  frame: {
    marginVertical: SPACING.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: ink.soft,
    borderRadius: radius.md,
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: ink.soft,
  },
  cell: { flex: 1, minWidth: 0, padding: SPACING.sm },
  headText: { fontWeight: '700' },
  cards: { marginVertical: SPACING.md, gap: SPACING.md },
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: ink.soft,
    borderRadius: radius.md,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
  },
  cardTitle: { paddingBottom: SPACING.sm },
  cardCell: {
    paddingVertical: SPACING.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: ink.soft,
  },
  eyebrow: { ...editorialType.caption, color: ink.primary },
  label: { ...editorialType.caption, fontWeight: '700', color: ink.primary },
  panelTitle: { paddingHorizontal: SPACING.md, paddingVertical: SPACING.sm },
  panelRow: { paddingHorizontal: SPACING.md, paddingVertical: SPACING.xs },
});

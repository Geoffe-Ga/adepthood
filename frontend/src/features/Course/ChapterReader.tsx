import { ChevronLeft } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Platform,
  ScrollView,
  Text,
  TouchableOpacity,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import Markdown, { type RenderRules } from 'react-native-markdown-display';

import { course as courseApi, type ContentBody, type ContentImage } from '../../api';
import { BottomFade } from '../../components/layout/BottomFade';
import { ContentContainer } from '../../components/layout/ContentContainer';
import { colors, rhythm, surface } from '../../design/tokens';
import ConfirmDialog from '../Habits/components/ConfirmDialog';
import type { FloatingSecondaryAction } from '../Journal/FloatingPromoteButton';
import QuoteSelectionSurface, { type CodePointSpan } from '../Journal/QuoteSelectionSurface';
import { webRole } from '../Journal/ReadOnlyMarkdownText';

import { resolveChapterHighlight, type ChapterHighlightSpan } from './chapterHighlight';
import ChapterHighlightPromote from './ChapterHighlightPromote';
import { ChapterPicture, ChapterPicturesProvider } from './ChapterPicture';
import ChapterPromoteExplainer from './ChapterPromoteExplainer';
import ChapterPromotionNotice from './ChapterPromotionNotice';
import { placeOf } from './chapterSourceMarks';
import { chapterTableRules } from './ChapterTable';
import styles, { markdownStyles } from './Course.styles';
import { chapterMarkdown, QUOTE_SOURCE_NODE } from './quoteSource';
import RetryButton from './RetryButton';
import { stripLeadingTitleHeading } from './stripLeadingTitleHeading';
import { useChapterPromotion } from './useChapterPromotion';

import { IconLabel } from '@/components/IconLabel';
import { useMountedRef } from '@/hooks/useMountedRef';

/** A passage folded out of the reader into the journal, with its scroll anchor. */
export interface WriteNotePassage {
  text: string;
  sourceTitle: string;
  scrollOffset: number;
}

const SCROLL_EVENT_THROTTLE = 16;
/**
 * How near the essay's end counts as being at it, in px. Matched to the veil's
 * height so the chapter controls arrive exactly as the fade starts its work.
 */
const READER_CONTROLS_REVEAL_THRESHOLD = rhythm.bottomFadeHeight;
const PASSAGE_SELECT_TEST_ID = 'passage-select';
/**
 * One gesture for both things a passage can become (#3660): the reader selects
 * it, and the floating pill offers Promote beside Write a note -- the same pill,
 * learned once, as on a journal page.
 */
const SELECT_PASSAGE_LABEL = 'Select a passage';
const PROMOTE_LABEL = 'Promote';
const PROMOTE_A11Y = 'Promote this passage';
const WRITE_NOTE_CONFIRM_LABEL = 'Write a note';
const WRITE_NOTE_A11Y = 'Write a note on this passage';
/** The surface's way out: back to the rendered chapter, never an undo of a promote. */
const DONE_LABEL = 'Done';
const DONE_A11Y = 'Back to the chapter';
const WRITE_NOTE_DIALOG_TITLE = 'Write a note on this passage?';
const WRITE_NOTE_DIALOG_MESSAGE = 'You can pick up right where you left off.';
const WRITE_NOTE_DIALOG_CANCEL = 'Keep reading';

/**
 * Small-caps eyebrow shown above the sheet title, keyed by content type.
 * Only the types listed here map to a label; others (e.g. seeded ``essay`` /
 * ``video`` / ``prompt`` chapters) resolve to ``undefined`` and render no
 * eyebrow, which the sheet header handles gracefully.
 */
const READER_EYEBROWS: Record<string, string> = {
  chapter: 'Chapter',
  resource: 'Resource',
  introduction: 'Introduction',
};

/**
 * Source descriptor for the reader.  ``kind`` decides which backend
 * endpoint we hit; everything else is plumbing.  Keeping this a tagged
 * union (rather than two separate components) lets us share the loading,
 * error, and empty states between chapter and site-resource reads.
 */
export type ChapterReaderSource =
  | { kind: 'content'; id: number }
  | { kind: 'resource'; slug: string }
  | { kind: 'intro'; stageNumber: number };

interface ChapterReaderProps {
  source: ChapterReaderSource;
  /** Title shown in the header until the live ``title`` from the manifest arrives. */
  fallbackTitle: string;
  /** Optional chapter controls, rendered as an overlay pinned to the reader's
   *  bottom edge — the content viewer passes its mark-read / reflect actions;
   *  omitted for untracked site resources. Called with whether the essay's end
   *  is in view, so the controls can stay out of the reader's way until there
   *  is nothing left to read. Being an overlay rather than a layout sibling is
   *  what keeps revealing them from moving the fade or reflowing the prose. */
  renderFooter?: (_atEssayEnd: boolean) => React.ReactNode;
  onBack: () => void;
  /** When provided, offers a calm "write a note on a passage" affordance. */
  onWriteNote?: (_passage: WriteNotePassage) => void;
  /** Restores the reading ScrollView to this offset on a warm return. */
  initialScrollOffset?: number;
  /**
   * A promoted quote's passage to open with chosen (#3659), in code points into
   * the SERVED body. The reader opens on its selection surface with that
   * passage selected; a span that no longer matches opens the chapter normally.
   */
  initialHighlight?: ChapterHighlightSpan;
}

/**
 * Only absolute web links leave the app (via the renderer's default
 * ``Linking.openURL``).  Relative paths in vendored Markdown point inside
 * the content repo — nothing the OS can open — so taps on them are
 * swallowed rather than thrown at the system as broken URLs.
 */
function isExternalWebUrl(url: string): boolean {
  return url.startsWith('https://') || url.startsWith('http://');
}

/**
 * Markdown render rules. A picture is either the course's own, which the server
 * hands out with the page, or an absolute web address; anything else draws
 * nothing, so no arbitrary URI scheme reaches the native image loader.
 */
export const markdownRules: RenderRules = {
  ...chapterTableRules,
  // Code says where it was typed, as the table rules' text does (#3661).
  code_inline: (node, _children, _parents, sheet, inherited = {}) => (
    <Text key={node.key} style={[inherited, sheet.code_inline]} {...placeOf(node)}>
      {node.content}
    </Text>
  ),
  image: (node: { key?: string; attributes?: { src?: string; alt?: string } }): React.ReactNode => {
    const src = node.attributes?.src ?? '';
    if (!isExternalWebUrl(src)) {
      return <ChapterPicture key={node.key} src={src} alt={node.attributes?.alt ?? ''} />;
    }
    // RN's Image with bounded sizing instead of the library's FitImage
    // (which fetches dimensions eagerly and is flaky under jest).
    return (
      <Image
        key={node.key}
        source={{ uri: src }}
        accessibilityLabel={node.attributes?.alt ?? 'Chapter image'}
        style={markdownStyles.contentImage}
        resizeMode="contain"
      />
    );
  },
  // Render a CommonMark soft break as a space (the library default emits '\n'), so hard-wrapped prose reflows.
  softbreak: (node: { key?: string }): React.ReactNode => <Text key={node.key}> </Text>,
  // A quotation to a screen reader as well as to the eye.
  blockquote: (node, children, _parents, sheet) => (
    <View
      key={node.key}
      testID="chapter-quote"
      role={webRole('blockquote')}
      style={sheet._VIEW_SAFE_blockquote}
    >
      {children}
    </View>
  ),
  [QUOTE_SOURCE_NODE]: (node, children, _parents, sheet) => (
    <View
      key={node.key}
      testID="chapter-quote-source"
      style={sheet[`_VIEW_SAFE_${QUOTE_SOURCE_NODE}`]}
    >
      {children}
    </View>
  ),
};

interface HeaderProps {
  title: string;
  onBack: () => void;
}

const ReaderHeader = ({ title, onBack }: HeaderProps): React.JSX.Element => (
  <View style={styles.viewerHeader}>
    <TouchableOpacity
      onPress={onBack}
      style={styles.viewerBackButton}
      testID="reader-back-button"
      accessibilityRole="button"
      accessibilityLabel="Go back"
    >
      <IconLabel icon={ChevronLeft} textStyle={styles.viewerBackText}>
        Back
      </IconLabel>
    </TouchableOpacity>
    <Text style={styles.viewerTitle} numberOfLines={1}>
      {title}
    </Text>
  </View>
);

interface SheetHeaderProps {
  eyebrow: string | undefined;
  title: string;
}

const ReaderSheetHeader = ({ eyebrow, title }: SheetHeaderProps): React.JSX.Element => (
  <>
    {eyebrow !== undefined && (
      <Text testID="reader-sheet-eyebrow" style={styles.readerEyebrow}>
        {eyebrow}
      </Text>
    )}
    <Text testID="reader-sheet-title" style={styles.readerTitle}>
      {title}
    </Text>
  </>
);

interface ErrorViewProps {
  message: string;
  onRetry: () => void;
}

const ErrorView = ({ message, onRetry }: ErrorViewProps): React.JSX.Element => (
  <View style={styles.readerError} testID="reader-error">
    <Text style={styles.readerErrorTitle}>This page couldn’t load right now</Text>
    <Text style={styles.readerErrorSubtitle}>{message}</Text>
    <RetryButton onRetry={onRetry} testID="reader-retry-button" />
  </View>
);

const EmptyView = (): React.JSX.Element => (
  <View style={styles.readerError} testID="reader-empty">
    <Text style={styles.readerErrorTitle}>Nothing here yet</Text>
    <Text style={styles.readerErrorSubtitle}>
      This chapter hasn’t been written yet. Check back soon.
    </Text>
  </View>
);

const READER_ERROR_MESSAGE = 'This chapter couldn’t load right now. Please try again.';

function fetchBody(source: ChapterReaderSource): Promise<ContentBody> {
  switch (source.kind) {
    case 'content':
      return courseApi.contentBody(source.id);
    case 'resource':
      return courseApi.siteResourceBody(source.slug);
    case 'intro':
      return courseApi.stageIntroBody(source.stageNumber);
  }
}

function fetchPicture(source: ChapterReaderSource, imageId: string): Promise<string> {
  switch (source.kind) {
    case 'content':
      return courseApi.contentImage(source.id, imageId);
    case 'resource':
      return courseApi.siteResourceImage(source.slug, imageId);
    case 'intro':
      return courseApi.stageIntroImage(source.stageNumber, imageId);
  }
}

/**
 * Stable primitive identity for a source.  Callers construct ``source`` as a
 * fresh inline literal on every render, so keying the fetch effect on the
 * object by reference re-runs it — and flashes the body back to a spinner — on
 * every parent re-render (e.g. mark-as-read).  Reducing the source to its
 * discriminants lets the effect fire only when the chapter actually changes,
 * and does so inside the hook so no caller can reintroduce the defect.
 */
function sourceKey(source: ChapterReaderSource): string {
  switch (source.kind) {
    case 'content':
      return `content:${source.id}`;
    case 'resource':
      return `resource:${source.slug}`;
    case 'intro':
      return `intro:${source.stageNumber}`;
  }
}

/** Loads a picture through the page that shows it; stable while the page is. */
function usePictureLoader(source: ChapterReaderSource): (_imageId: string) => Promise<string> {
  const sourceRef = useRef(source);
  sourceRef.current = source;
  return useCallback((imageId: string) => fetchPicture(sourceRef.current, imageId), []);
}

/** A page with no pictures: one identity, so it never re-renders the Markdown. */
const NO_PICTURES: ContentImage[] = [];

function useContentBody(source: ChapterReaderSource): {
  body: ContentBody | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
} {
  const [body, setBody] = useState<ContentBody | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const isMountedRef = useMountedRef();
  // Hold the latest ``source`` so the fetch effect can read it without taking
  // the (referentially unstable) object as a dependency — see ``sourceKey``.
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const fetchKey = sourceKey(source);

  useEffect(() => {
    setLoading(true);
    setError(null);
    // The API call omits the explicit token — ``api/index.ts``'s
    // ``request()`` helper falls back to the global ``tokenGetter``
    // (set by ``AuthContext`` at sign-in), so the bearer header is
    // attached automatically.  Same pattern as ``stagesApi.listAll()``
    // and the other "no explicit token" callers in the codebase.
    const promise = fetchBody(sourceRef.current);

    promise
      .then((result) => {
        if (!isMountedRef.current) return;
        setBody(result);
      })
      .catch(() => {
        if (!isMountedRef.current) return;
        setError(READER_ERROR_MESSAGE);
      })
      .finally(() => {
        if (!isMountedRef.current) return;
        setLoading(false);
      });
  }, [fetchKey, refreshKey, isMountedRef]);

  const retry = useCallback(() => setRefreshKey((n) => n + 1), []);
  return { body, loading, error, retry };
}

interface PassageSelection {
  selecting: boolean;
  /** The passage the surface mounts with chosen: a deep link's, until it is left. */
  seed: CodePointSpan | undefined;
  /** The passage chosen right now, in the shown text; null before any is. */
  span: CodePointSpan | null;
  dialogVisible: boolean;
  onScroll: (_event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  beginSelection: () => void;
  cancelSelection: () => void;
  handleSelectionChange: (_span: CodePointSpan) => void;
  openDialog: () => void;
  /** Offer a note on words highlighted on the page, with no selection field open (#3661). */
  beginNoteOn: (_span: CodePointSpan) => void;
  closeDialog: () => void;
  confirmNote: () => void;
}

/** The reader's scroll offset, and the one captured when a note was begun. */
function useScrollCapture(): Pick<PassageSelection, 'onScroll'> & {
  capture: () => void;
  capturedOffset: number;
} {
  const latest = useRef(0);
  const [capturedOffset, setCapturedOffset] = useState(0);
  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    latest.current = event.nativeEvent.contentOffset.y;
  }, []);
  const capture = useCallback(() => setCapturedOffset(latest.current), []);
  return { onScroll, capture, capturedOffset };
}

/**
 * Own the write-note gesture: track the latest scroll offset, snapshot it at the
 * moment the affordance is pressed, hold the emitted code-point span, and slice
 * the passage by code points when the reader confirms.
 *
 * Given a ``seed`` (a promoted quote's passage, #3659) the reader starts in
 * selection mode with it chosen. Leaving selection mode spends the seed, so a
 * note begun later starts from nothing chosen, as it always has.
 */
function usePassageSelection(
  markdown: string,
  sourceTitle: string,
  onWriteNote?: (_passage: WriteNotePassage) => void,
  initialSeed?: CodePointSpan,
): PassageSelection {
  const [seed, setSeed] = useState<CodePointSpan | undefined>(initialSeed);
  const [selecting, setSelecting] = useState(initialSeed != null);
  const [dialogVisible, setDialogVisible] = useState(false);
  const [span, setSpan] = useState<CodePointSpan | null>(initialSeed ?? null);
  const { onScroll, capture, capturedOffset } = useScrollCapture();

  const beginSelection = useCallback(() => {
    capture();
    setSelecting(true);
  }, [capture]);

  const cancelSelection = useCallback(() => {
    setSeed(undefined);
    setSpan(null);
    setSelecting(false);
  }, []);
  const handleSelectionChange = useCallback((next: CodePointSpan) => setSpan(next), []);
  const openDialog = useCallback(() => setDialogVisible(true), []);
  const beginNoteOn = useCallback(
    (highlighted: CodePointSpan) => {
      capture();
      setSpan(highlighted);
      setDialogVisible(true);
    },
    [capture],
  );
  const closeDialog = useCallback(() => {
    setDialogVisible(false);
    // The field keeps its passage; one highlighted on the page was let go already.
    if (!selecting) setSpan(null);
  }, [selecting]);

  const confirmNote = useCallback(() => {
    if (onWriteNote && span) {
      const text = Array.from(markdown).slice(span.start, span.end).join('');
      onWriteNote({ text, sourceTitle, scrollOffset: capturedOffset });
    }
    setDialogVisible(false);
    setSeed(undefined);
    setSelecting(false);
  }, [onWriteNote, span, markdown, sourceTitle, capturedOffset]);

  const dialog = { dialogVisible, openDialog, beginNoteOn, closeDialog, confirmNote };
  const field = { selecting, seed, span, beginSelection, cancelSelection, handleSelectionChange };
  return { ...field, ...dialog, onScroll };
}

interface EssayEndHandlers {
  onScroll: (_event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  onLayout: (_event: LayoutChangeEvent) => void;
  onContentSizeChange: (_width: number, _height: number) => void;
}

/**
 * Report whether the end of the essay is in view.
 *
 * The three numbers that answer that question arrive on three different
 * callbacks — the viewport height on layout, the essay's height on
 * content-size change, the scroll position on scroll — so each is held in a ref
 * and the verdict is recomputed from all three whenever any one of them lands.
 * Until both measurements are real the verdict is withheld: a zero-height
 * reading would compute as "already at the end" and flash the controls on a
 * long essay before its first layout.
 *
 * The verdict is one distance-from-end comparison, which cannot oscillate on a
 * single scroll event: the controls it gates are a pure overlay, so revealing
 * them changes neither the essay's height nor the viewport, and no input to the
 * comparison depends on its output. Hysteresis would only be needed if showing
 * the controls could reflow the content that decides whether to show them.
 *
 * ``hasNoEssay`` short-circuits all of that: an unwritten chapter has no end to
 * scroll to, so its controls are due immediately.
 */
function useEssayEndSignal(
  onEndReachedChange: (_reached: boolean) => void,
  hasNoEssay: boolean,
): EssayEndHandlers {
  const viewportHeightRef = useRef(0);
  const contentHeightRef = useRef(0);
  const scrollOffsetRef = useRef(0);

  useEffect(() => {
    if (hasNoEssay) onEndReachedChange(true);
  }, [hasNoEssay, onEndReachedChange]);

  const report = useCallback(() => {
    const viewport = viewportHeightRef.current;
    const content = contentHeightRef.current;
    if (viewport <= 0 || content <= 0) return;
    const distanceToEnd = content - (scrollOffsetRef.current + viewport);
    onEndReachedChange(distanceToEnd <= READER_CONTROLS_REVEAL_THRESHOLD);
  }, [onEndReachedChange]);

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      scrollOffsetRef.current = event.nativeEvent.contentOffset.y;
      report();
    },
    [report],
  );

  const onLayout = useCallback(
    (event: LayoutChangeEvent) => {
      viewportHeightRef.current = event.nativeEvent.layout.height;
      report();
    },
    [report],
  );

  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      contentHeightRef.current = height;
      report();
    },
    [report],
  );

  return { onScroll, onLayout, onContentSizeChange };
}

/** Fan one scroll event out to both listeners the reading sheet feeds. */
function useMergedScroll(
  first: (_event: NativeSyntheticEvent<NativeScrollEvent>) => void,
  second: (_event: NativeSyntheticEvent<NativeScrollEvent>) => void,
): (_event: NativeSyntheticEvent<NativeScrollEvent>) => void {
  return useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      first(event);
      second(event);
    },
    [first, second],
  );
}

interface ReadingSheetProps {
  markdown: string;
  eyebrow: string | undefined;
  title: string;
  /** A chapter offers Select a passage; an introduction or a resource does not. */
  canSelect: boolean;
  initialScrollOffset: number | undefined;
  onScroll: (_event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  onLayout: (_event: LayoutChangeEvent) => void;
  onContentSizeChange: (_width: number, _height: number) => void;
  onBeginNote: () => void;
  /** The element the chapter's words are drawn in. */
  textRef: React.RefObject<View | null>;
}

/** The reading view: the markdown sheet plus the calm invitation to select a passage. */
const ReadingSheet = ({
  markdown,
  eyebrow,
  title,
  canSelect,
  initialScrollOffset,
  onScroll,
  onLayout,
  onContentSizeChange,
  onBeginNote,
  textRef,
}: ReadingSheetProps): React.JSX.Element => (
  <ScrollView
    style={styles.readerScroll}
    contentContainerStyle={{ paddingBottom: rhythm.bottomFadeHeight }}
    testID="reader-markdown"
    onScroll={onScroll}
    onLayout={onLayout}
    onContentSizeChange={onContentSizeChange}
    scrollEventThrottle={SCROLL_EVENT_THROTTLE}
    contentOffset={initialScrollOffset != null ? { x: 0, y: initialScrollOffset } : undefined}
  >
    <ContentContainer testID="reader-column">
      <View style={styles.readerSheet}>
        <ReaderSheetHeader eyebrow={eyebrow} title={title} />
        {canSelect && (
          <TouchableOpacity
            testID="reader-write-note-affordance"
            onPress={onBeginNote}
            accessibilityRole="button"
            accessibilityLabel={SELECT_PASSAGE_LABEL}
          >
            <Text style={styles.readerWriteNoteLink}>{SELECT_PASSAGE_LABEL}</Text>
          </TouchableOpacity>
        )}
        <View ref={textRef} testID="chapter-text">
          <Markdown
            style={markdownStyles}
            rules={markdownRules}
            markdownit={chapterMarkdown}
            onLinkPress={isExternalWebUrl}
          >
            {markdown}
          </Markdown>
        </View>
      </View>
    </ContentContainer>
  </ScrollView>
);

interface SelectingSheetProps {
  markdown: string;
  eyebrow: string | undefined;
  title: string;
  selection: PassageSelection;
  /** The chapter's id and its body as served, which a promote's offsets index. */
  promoteFrom: PromoteSource;
}

/** A chapter a passage can be promoted from: its id, and the body exactly as served. */
interface PromoteSource {
  contentId: number;
  served: string;
}

/** The write-note confirm, unchanged: the journal handoff begins only once the reader says so. */
function WriteNoteDialog({ selection }: { selection: PassageSelection }): React.JSX.Element {
  return (
    <ConfirmDialog
      visible={selection.dialogVisible}
      testID="write-note-dialog"
      title={WRITE_NOTE_DIALOG_TITLE}
      message={WRITE_NOTE_DIALOG_MESSAGE}
      cancelLabel={WRITE_NOTE_DIALOG_CANCEL}
      cancelTestID="write-note-dialog-cancel"
      confirmLabel={WRITE_NOTE_CONFIRM_LABEL}
      confirmTestID="write-note-dialog-confirm"
      onCancel={selection.closeDialog}
      onConfirm={selection.confirmNote}
    />
  );
}

/** The selection view's scrolling sheet: the header, then the surface. */
function SelectionScroll({
  eyebrow,
  title,
  children,
}: {
  eyebrow: string | undefined;
  title: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <ScrollView
      style={styles.readerScroll}
      contentContainerStyle={{ paddingBottom: rhythm.bottomFadeHeight }}
    >
      <ContentContainer testID="reader-column">
        <View style={styles.readerSheet}>
          <ReaderSheetHeader eyebrow={eyebrow} title={title} />
          {children}
        </View>
      </ContentContainer>
    </ScrollView>
  );
}

/** The pill over highlighted words, named as over the selection field. */
const PILL_NAMING = {
  promote: { label: PROMOTE_LABEL, accessibilityLabel: PROMOTE_A11Y },
  note: { label: WRITE_NOTE_CONFIRM_LABEL, accessibilityLabel: WRITE_NOTE_A11Y },
} as const;

/** The surface's footer way out, named for a chapter: Done, back to the rendered text. */
const DONE_NAMING = { cancelLabel: DONE_LABEL, cancelAccessibilityLabel: DONE_A11Y } as const;

/** Write a note, offered beside Promote on the pill; its testID is the old footer confirm's. */
function useWriteNoteAction(openDialog: () => void): FloatingSecondaryAction {
  return useMemo(
    () => ({
      label: WRITE_NOTE_CONFIRM_LABEL,
      accessibilityLabel: WRITE_NOTE_A11Y,
      onPress: openDialog,
      testID: `${PASSAGE_SELECT_TEST_ID}-confirm`,
    }),
    [openDialog],
  );
}

/**
 * Selection on a chapter: the floating pill offers Promote, with Write a note
 * beside it. The first Promote explains itself; its notice floats where the
 * pill rides.
 */
function SelectingSheet({
  markdown,
  eyebrow,
  title,
  selection,
  promoteFrom,
}: SelectingSheetProps): React.JSX.Element {
  const promotion = useChapterPromotion(
    promoteFrom.contentId,
    promoteFrom.served,
    title,
    selection.span,
  );
  const writeNote = useWriteNoteAction(selection.openDialog);
  const chosen = selection.span !== null && selection.span.end > selection.span.start;
  return (
    <>
      <SelectionScroll eyebrow={eyebrow} title={title}>
        <QuoteSelectionSurface
          body={markdown}
          testID={PASSAGE_SELECT_TEST_ID}
          confirmLabel={PROMOTE_LABEL}
          confirmAccessibilityLabel={PROMOTE_A11Y}
          secondaryAction={writeNote}
          confirmBusy={promotion.busy}
          clearSelectionKey={promotion.clearKey}
          {...DONE_NAMING}
          onSelectionChange={selection.handleSelectionChange}
          onCancel={selection.cancelSelection}
          onConfirm={promotion.onPromote}
          initialSelection={selection.seed}
        />
      </SelectionScroll>
      <ChapterPromotionNotice feedback={promotion.feedback} lifted={chosen} />
      <ChapterPromoteExplainer explainer={promotion.explainer} />
      <WriteNoteDialog selection={selection} />
    </>
  );
}

interface ReaderBodyProps {
  body: ContentBody;
  /** The chapter's id, when the reading is a chapter a passage can be promoted from. */
  contentId: number | null;
  onWriteNote?: (_passage: WriteNotePassage) => void;
  initialScrollOffset?: number;
  initialHighlight?: ChapterHighlightSpan;
  /** Told whether the essay's end is in view, so the reader can offer its
   *  chapter controls only once there is nothing left to read. */
  onEndReachedChange: (_reached: boolean) => void;
}

interface ReadingViewProps extends Omit<
  ReadingSheetProps,
  'canSelect' | 'onBeginNote' | 'textRef'
> {
  selection: PassageSelection;
  /** The chapter a passage can be taken from; null for an introduction or a resource. */
  promoteFrom: PromoteSource | null;
  onHighlightChange: (_highlighted: boolean) => void;
}

/**
 * The rendered chapter under its bottom fade. The veil covers the reading sheet
 * for all but the last inch of the scroll, so the sheet's own ground is the
 * only color it can honestly resolve to; fading toward the desk behind the
 * sheet printed a band of a color that was nowhere under the text.
 */
const ReadingView = ({
  selection,
  promoteFrom,
  onHighlightChange,
  ...sheet
}: ReadingViewProps): React.JSX.Element => {
  const textRef = useRef<View>(null);
  return (
    <>
      <ReadingSheet
        {...sheet}
        canSelect={promoteFrom !== null}
        onBeginNote={selection.beginSelection}
        textRef={textRef}
      />
      <BottomFade color={surface.canvas} testID="reader-bottom-fade" />
      {Platform.OS === 'web' && promoteFrom !== null ? (
        <>
          <ChapterHighlightPromote
            {...promoteFrom}
            markdown={sheet.markdown}
            title={sheet.title}
            textRef={textRef}
            naming={PILL_NAMING}
            onWriteNote={selection.beginNoteOn}
            onHighlightChange={onHighlightChange}
          />
          <WriteNoteDialog selection={selection} />
        </>
      ) : null}
    </>
  );
};

/**
 * Keep the chapter controls (mark read, reflect, prev / next) out of selection
 * mode: they float at the reader's foot, where the selection footer and the
 * Promote pill live. Back on the rendered chapter, its fresh layout reports
 * afresh whether the essay's end is in view.
 */
function useControlsAwayWhileSelecting(
  selecting: boolean,
  onEndReachedChange: (_reached: boolean) => void,
): void {
  useEffect(() => {
    if (selecting) onEndReachedChange(false);
  }, [selecting, onEndReachedChange]);
}

/**
 * The same while words are highlighted on the page: the pill rides where the
 * chapter controls would, so they step aside and come back when it goes.
 */
function useControlsAwayWhileHighlighted(onEndReachedChange: (_reached: boolean) => void): {
  reportEnd: (_reached: boolean) => void;
  onHighlightChange: (_highlighted: boolean) => void;
} {
  const atEnd = useRef(false);
  const highlighted = useRef(false);
  const reportEnd = useCallback(
    (reached: boolean) => {
      atEnd.current = reached;
      onEndReachedChange(reached && !highlighted.current);
    },
    [onEndReachedChange],
  );
  const onHighlightChange = useCallback(
    (next: boolean) => {
      if (next === highlighted.current) return;
      highlighted.current = next;
      onEndReachedChange(atEnd.current && !next);
    },
    [onEndReachedChange],
  );
  return { reportEnd, onHighlightChange };
}

/** The chapter a passage can be promoted from, or null for an introduction or a resource. */
function usePromoteSource(contentId: number | null, served: string): PromoteSource | null {
  return useMemo(() => (contentId === null ? null : { contentId, served }), [contentId, served]);
}

/** Renders the loaded body: empty notice, reading sheet, or selection surface. */
const ReaderBody = ({
  body,
  contentId,
  onWriteNote,
  initialScrollOffset,
  initialHighlight,
  onEndReachedChange,
}: ReaderBodyProps): React.JSX.Element => {
  const { body_markdown: served, title } = body;
  const markdown = useMemo(() => stripLeadingTitleHeading(served, title), [served, title]);
  const seed = resolveChapterHighlight(served, title, initialHighlight);
  const selection = usePassageSelection(markdown, title, onWriteNote, seed);
  const eyebrow = READER_EYEBROWS[body.content_type];
  const isEmpty = markdown.trim() === '';
  const { reportEnd, onHighlightChange } = useControlsAwayWhileHighlighted(onEndReachedChange);
  const essayEnd = useEssayEndSignal(reportEnd, isEmpty);
  const handleScroll = useMergedScroll(selection.onScroll, essayEnd.onScroll);
  useControlsAwayWhileSelecting(selection.selecting, reportEnd);
  const promoteFrom = usePromoteSource(contentId, served);
  const canTakePassage = onWriteNote != null ? promoteFrom : null;

  if (isEmpty) {
    return <EmptyView />;
  }

  // Selecting, the field and its pinned footer and pill own the reader's foot,
  // so the bottom fade stands down rather than washing over them.
  return (
    <View style={styles.readerScrollRegion}>
      {selection.selecting && promoteFrom !== null ? (
        <SelectingSheet
          markdown={markdown}
          eyebrow={eyebrow}
          title={title}
          selection={selection}
          promoteFrom={promoteFrom}
        />
      ) : (
        <ReadingView
          markdown={markdown}
          eyebrow={eyebrow}
          title={title}
          selection={selection}
          promoteFrom={canTakePassage}
          onHighlightChange={onHighlightChange}
          initialScrollOffset={initialScrollOffset}
          onScroll={handleScroll}
          onLayout={essayEnd.onLayout}
          onContentSizeChange={essayEnd.onContentSizeChange}
        />
      )}
    </View>
  );
};

interface ChapterControls {
  revealed: boolean;
  onEndReachedChange: (_reached: boolean) => void;
}

/**
 * Whether the chapter controls are due.
 *
 * They are due once the reader has reached the end of the essay — and also on a
 * chapter that failed to load, which has no end to reach and where these
 * controls are the only way out. While a chapter is still loading they stay
 * away, so navigating Next re-arms the reveal rather than letting the incoming
 * essay inherit the outgoing one's "the reader is at the end".
 */
function useChapterControls(
  fetchKey: string,
  loading: boolean,
  error: string | null,
): ChapterControls {
  const [atEssayEnd, setAtEssayEnd] = useState(false);
  useEffect(() => {
    setAtEssayEnd(false);
  }, [fetchKey]);
  const failedToLoad = !loading && error !== null;
  return { revealed: atEssayEnd || failedToLoad, onEndReachedChange: setAtEssayEnd };
}

interface ReaderContentProps {
  body: ContentBody | null;
  contentId: number | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
  onWriteNote?: (_passage: WriteNotePassage) => void;
  initialScrollOffset?: number;
  initialHighlight?: ChapterHighlightSpan;
  onEndReachedChange: (_reached: boolean) => void;
}

/** The reader's one live region: spinner, error, or the loaded body. */
const ReaderContent = ({
  body,
  contentId,
  loading,
  error,
  retry,
  onWriteNote,
  initialScrollOffset,
  initialHighlight,
  onEndReachedChange,
}: ReaderContentProps): React.JSX.Element | null => {
  if (loading) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator testID="reader-loading" size="large" color={colors.text.secondary} />
      </View>
    );
  }
  if (error !== null) {
    return <ErrorView message={error} onRetry={retry} />;
  }
  if (body === null) {
    return null;
  }
  return (
    <ReaderBody
      body={body}
      contentId={contentId}
      onWriteNote={onWriteNote}
      initialScrollOffset={initialScrollOffset}
      initialHighlight={initialHighlight}
      onEndReachedChange={onEndReachedChange}
    />
  );
};

const ChapterReader = ({
  source,
  fallbackTitle,
  renderFooter,
  onBack,
  onWriteNote,
  initialScrollOffset,
  initialHighlight,
}: ChapterReaderProps): React.JSX.Element => {
  const { body, loading, error, retry } = useContentBody(source);
  const loadPicture = usePictureLoader(source);
  const controls = useChapterControls(sourceKey(source), loading, error);

  return (
    <View style={styles.viewerContainer} testID="chapter-reader">
      <ReaderHeader title={body?.title || fallbackTitle} onBack={onBack} />
      <ChapterPicturesProvider images={body?.images ?? NO_PICTURES} load={loadPicture}>
        <ReaderContent
          body={body}
          contentId={source.kind === 'content' ? source.id : null}
          loading={loading}
          error={error}
          retry={retry}
          onWriteNote={onWriteNote}
          initialScrollOffset={initialScrollOffset}
          initialHighlight={initialHighlight}
          onEndReachedChange={controls.onEndReachedChange}
        />
      </ChapterPicturesProvider>
      {renderFooter !== undefined && (
        <View pointerEvents="box-none" style={styles.readerFooterOverlay}>
          {renderFooter(controls.revealed)}
        </View>
      )}
    </View>
  );
};

export default ChapterReader;

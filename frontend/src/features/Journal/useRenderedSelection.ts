/**
 * ``useRenderedSelection`` -- the words a reader has selected on the page
 * itself, as a span of its source (#3661).
 *
 * Web only: a browser reports what is selected in rendered text, and React
 * Native does not, so on iOS and Android this never offers anything and the
 * selection field stays the way to choose a passage.
 *
 * What a browser does with a selection does not all suit a floating button, so
 * this settles four things besides reading it:
 *
 * - **While the mouse is dragging** nothing is offered: a pill rising under the
 *   pointer would be selected past, or into.
 * - **Pressing the pill** would clear the selection before the press is heard.
 *   The press is kept from moving it (mouse), and where the browser clears it
 *   regardless (touch) the last span is held until the reader presses elsewhere.
 * - **A drag that ends on something tappable** ends in a click: a margin note
 *   under the words would open, or a letter's card would close when the mouse
 *   is let go over the scrim. The click that ends a selecting drag goes nowhere.
 * - **An end past the text** is taken as the text's own edge when only blank
 *   space was crossed (a triple-click on the last paragraph ends at the start
 *   of whatever comes next). One that reaches other words is not a passage.
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { Platform, type View } from 'react-native';

import type { AnchorSpan } from './anchorSpan';
import type { RenderedRange, RenderedSpanMapper } from './renderedSourceSpan';

export interface RenderedSelection {
  /** The selected passage while it is in view; null when there is none to offer. */
  span: AnchorSpan | null;
  /** Goes on whatever holds the pill, so a press on it leaves the selection be. */
  pillRef: RefObject<View | null>;
  /** Let the passage go, in the browser too. */
  clear: () => void;
}

/** What the listeners tell the hook. */
interface SelectionReport {
  onSpan: (_span: AnchorSpan | null) => void;
  onInView: (_inView: boolean) => void;
}

interface SelectionWatch {
  container: () => Element | null;
  pill: () => Element | null;
  toSourceSpan: RenderedSpanMapper;
  report: SelectionReport;
}

const PRIMARY_BUTTON = 0;
const CAPTURE = Object.freeze({ capture: true });

/** On web a ref holds the DOM element react-native-web drew. */
function elementOf(ref: RefObject<unknown>): Element | null {
  return ref.current as Element | null;
}

function holds(element: Element | null, target: EventTarget | null): boolean {
  return element !== null && target !== null && element.contains(target as Node);
}

/** The document's selection as a range, or null while nothing is selected. */
function selectedRange(doc: Document): Range | null {
  const selection = doc.getSelection();
  if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return null;
  return selection.getRangeAt(0);
}

/** Whether only blank space lies between the container's far edge and the range's own. */
function onlyBlankPast(
  doc: Document,
  container: Element,
  range: Range,
  edge: 'start' | 'end',
): boolean {
  const between = doc.createRange();
  between.selectNodeContents(container);
  between.collapse(edge === 'start');
  if (edge === 'start') between.setStart(range.startContainer, range.startOffset);
  else between.setEnd(range.endContainer, range.endOffset);
  return between.toString().trim() === '';
}

/** The part of ``range`` to map, or null when it is not a selection of this text. */
function rangeWithin(doc: Document, container: Element, range: Range): RenderedRange | null {
  if (!range.intersectsNode(container)) return null;
  const { startContainer, startOffset, endContainer, endOffset } = range;
  const within = { startContainer, startOffset, endContainer, endOffset };
  if (!container.contains(startContainer)) {
    if (!onlyBlankPast(doc, container, range, 'start')) return null;
    Object.assign(within, { startContainer: container, startOffset: 0 });
  }
  if (!container.contains(endContainer)) {
    if (!onlyBlankPast(doc, container, range, 'end')) return null;
    Object.assign(within, { endContainer: container, endOffset: container.childNodes.length });
  }
  return within;
}

/** Whether any of ``range`` shows through the window and every scroller around the text. */
function isInView(container: Element, range: Range): boolean {
  let top = 0;
  let bottom = globalThis.innerHeight;
  for (let box = container.parentElement; box !== null; box = box.parentElement) {
    if (globalThis.getComputedStyle(box).overflowY === 'visible') continue;
    const rect = box.getBoundingClientRect();
    top = Math.max(top, rect.top);
    bottom = Math.min(bottom, rect.bottom);
  }
  const rect = range.getBoundingClientRect();
  return rect.bottom > top && rect.top < bottom;
}

/** Report the selected passage as it changes. Returns the way to stop. */
function watchSelection(doc: Document, watch: SelectionWatch): () => void {
  const { container, pill, toSourceSpan, report } = watch;
  let dragging = false;
  let holding = false;
  let shown: Range | null = null;

  const place = (): void => {
    const text = container();
    if (shown !== null && text !== null) report.onInView(isInView(text, shown));
  };
  const read = (): void => {
    const text = container();
    const range = selectedRange(doc);
    if (holding && range === null) return;
    const within = text === null || range === null ? null : rangeWithin(doc, text, range);
    const span = text === null || within === null ? null : toSourceSpan(text, within);
    shown = span === null || range === null ? null : range.cloneRange();
    report.onSpan(span);
    place();
  };
  const onChange = (): void => {
    if (dragging) report.onSpan(null);
    else read();
  };
  const onPointerDown = (event: PointerEvent): void => {
    const released = holding;
    holding = holds(pill(), event.target);
    dragging = !holding && event.pointerType === 'mouse' && event.button === PRIMARY_BUTTON;
    if (released && !holding) read();
  };
  const onPointerEnd = (): void => {
    if (!dragging) return;
    dragging = false;
    read();
  };
  const onMouseDown = (event: MouseEvent): void => {
    if (holds(pill(), event.target)) event.preventDefault();
  };

  // A selection made before this text was redrawn is read against it now.
  read();
  return listenAll(doc, {
    selectionchange: onChange,
    pointerdown: onPointerDown,
    pointerup: onPointerEnd,
    pointercancel: onPointerEnd,
    mousedown: onMouseDown,
    scroll: place,
  });
}

/** A selection's own ends: equal before and after a press that chose nothing new. */
function selectionEnds(doc: Document): readonly unknown[] {
  const selection = doc.getSelection();
  if (selection === null) return [];
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  return [anchorNode, anchorOffset, focusNode, focusOffset];
}

/** Swallow the click that ends a drag which selected words of this text. */
function guardSelectingDrag(doc: Document, container: () => Element | null): () => void {
  let endsAtPress: readonly unknown[] | null = null;
  const onPointerDown = (event: PointerEvent): void => {
    endsAtPress = holds(container(), event.target) ? selectionEnds(doc) : null;
  };
  const onClick = (event: MouseEvent): void => {
    const before = endsAtPress;
    endsAtPress = null;
    // ``detail`` is 0 for a click made with the keyboard.
    if (before === null || event.detail === 0 || selectedRange(doc) === null) return;
    if (selectionEnds(doc).every((end, index) => end === before[index])) return;
    event.preventDefault();
    event.stopPropagation();
  };
  return listenAll(doc, { pointerdown: onPointerDown, click: onClick });
}

type Listeners = { [Name in keyof DocumentEventMap]?: (_event: DocumentEventMap[Name]) => void };

/**
 * Listen on the document ahead of every handler on the page (the capture
 * phase, which is also where another element's ``scroll`` is heard). Holds on
 * to the document it was given: by teardown the global may be gone.
 */
function listenAll(doc: Document, listeners: Listeners): () => void {
  const entries = Object.entries(listeners) as [string, EventListener][];
  for (const [name, listener] of entries) doc.addEventListener(name, listener, CAPTURE);
  return () => {
    for (const [name, listener] of entries) doc.removeEventListener(name, listener, CAPTURE);
  };
}

function sameSpan(a: AnchorSpan | null, b: AnchorSpan | null): boolean {
  return a?.start === b?.start && a?.end === b?.end;
}

/**
 * Watch the selection inside ``containerRef``'s element, mapped by
 * ``toSourceSpan`` -- a stable function, since a new one is read as new text.
 */
export function useRenderedSelection(
  containerRef: RefObject<unknown>,
  toSourceSpan: RenderedSpanMapper,
): RenderedSelection {
  const pillRef = useRef<View>(null);
  const [span, setSpan] = useState<AnchorSpan | null>(null);
  const [inView, setInView] = useState(true);
  const onSpan = useCallback((next: AnchorSpan | null) => {
    setSpan((previous) => (sameSpan(previous, next) ? previous : next));
  }, []);

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return undefined;
    const doc = document;
    const container = (): Element | null => elementOf(containerRef);
    const stopWatching = watchSelection(doc, {
      container,
      pill: () => elementOf(pillRef),
      toSourceSpan,
      report: { onSpan, onInView: setInView },
    });
    const stopGuarding = guardSelectingDrag(doc, container);
    return () => {
      stopWatching();
      stopGuarding();
    };
  }, [containerRef, toSourceSpan, onSpan]);

  const clear = useCallback(() => {
    if (typeof document !== 'undefined') document.getSelection()?.removeAllRanges();
    setSpan(null);
  }, []);

  return { span: inView ? span : null, pillRef, clear };
}

import { describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { Text } from 'react-native';
import renderer from 'react-test-renderer';

import { AppLink, InlineLink } from '../AppLink';

/**
 * The links as react-native-web really renders them (#3477): these suites swap
 * the native module for the web one, so what they read is the DOM element and
 * the handlers a browser gets. No browser runs here, so what a real one does
 * with an `<a href>` on Enter is taken from the platform.
 */
jest.mock('react-native', () => jest.requireActual('react-native-web'));

const PAGE = 'https://example.com/guide';
const ID = 'link-under-test';

interface DomProps {
  [name: string]: unknown;
  onClick?: (_event: unknown) => void;
  onKeyDownCapture?: (_event: unknown) => void;
}

/** As much of a rendered node as these suites read; react-test-renderer ships no types here. */
interface DomNode {
  type: unknown;
  props: DomProps;
  findAll: (_matches: (_node: DomNode) => boolean) => DomNode[];
}

function renderRoot(element: React.JSX.Element): DomNode {
  let rendered: { root: DomNode } | undefined;
  renderer.act(() => {
    rendered = renderer.create(element);
  });
  return rendered!.root;
}

function mount(element: React.JSX.Element): DomNode {
  const found = renderRoot(element).findAll(
    (node) => typeof node.type === 'string' && node.props['data-testid'] === ID,
  );
  expect(found).toHaveLength(1);
  return found[0]!;
}

/** A click as the browser dispatches it on the link's own element. */
function click(link: DomNode): { preventDefault: jest.Mock } {
  const event = { altKey: false, preventDefault: jest.fn(), stopPropagation: jest.fn() };
  renderer.act(() => link.props.onClick?.(event));
  return event;
}

/** One keydown on the link, or on something focusable inside it. */
function press(link: DomNode, key: string, over: { repeat?: boolean; inner?: boolean }) {
  const element = { click: () => click(link) };
  const event = {
    key,
    repeat: over.repeat ?? false,
    currentTarget: element,
    target: over.inner ? {} : element,
    preventDefault: jest.fn(),
    stopPropagation: jest.fn(),
  };
  renderer.act(() => link.props.onKeyDownCapture?.(event));
  return event;
}

describe('a link out of the app', () => {
  it('is a real anchor that opens its own tab, and leaves the opening to the browser', () => {
    const link = mount(
      <AppLink href={PAGE} accessibilityLabel="Read the guide" testID={ID}>
        <Text>Guide</Text>
      </AppLink>,
    );
    expect(link.type).toBe('a');
    expect(link.props).toMatchObject({
      href: PAGE,
      target: '_blank',
      rel: 'noopener noreferrer',
      role: 'link',
      'aria-label': 'Read the guide',
    });
    // Nothing takes the key or the click off the browser, so Enter follows the href.
    expect(link.props.onKeyDownCapture).toBeUndefined();
    expect(click(link).preventDefault).not.toHaveBeenCalled();
  });

  it('opens a mail address without a tab for a page that does not exist', () => {
    const link = mount(<AppLink href="mailto:sam@example.com" testID={ID} />);
    expect(link.type).toBe('a');
    expect(link.props.href).toBe('mailto:sam@example.com');
    expect(link.props.target).toBeUndefined();
  });

  it.each(['javascript:alert(1)', 'http://example.com', ''])('draws no anchor for %j', (href) => {
    const root = renderRoot(
      <AppLink href={href}>
        <Text>Guide</Text>
      </AppLink>,
    );
    expect(root.findAll((node) => node.type === 'a')).toEqual([]);
    expect(root.findAll((node) => node.props.children === 'Guide')).not.toEqual([]);
  });
});

const IN_APP: [string, (_onPress: () => void) => React.JSX.Element][] = [
  ['AppLink', (onPress) => <AppLink onPress={onPress} testID={ID} />],
  ['InlineLink', (onPress) => <InlineLink onPress={onPress} testID={ID} />],
];

describe.each(IN_APP)('a link within the app: %s', (_name, element) => {
  it.each(['Enter', ' ', 'Spacebar'])('follows once on %j, and takes the key', (key) => {
    const onPress = jest.fn();
    const link = mount(element(onPress));
    expect(link.props).toMatchObject({ role: 'link', tabIndex: '0' });
    const event = press(link, key, {});
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(event.stopPropagation).toHaveBeenCalledTimes(1);
  });

  it('leaves other keys, and keys pressed on something inside it, alone', () => {
    const onPress = jest.fn();
    const link = mount(element(onPress));
    const events = [
      press(link, 'Tab', {}),
      press(link, 'a', {}),
      press(link, 'Enter', { inner: true }),
    ];
    expect(onPress).not.toHaveBeenCalled();
    for (const event of events) expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it('does not follow again while the key is held', () => {
    const onPress = jest.fn();
    press(mount(element(onPress)), 'Enter', { repeat: true });
    expect(onPress).not.toHaveBeenCalled();
  });

  it('still follows a click', () => {
    const onPress = jest.fn();
    click(mount(element(onPress)));
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

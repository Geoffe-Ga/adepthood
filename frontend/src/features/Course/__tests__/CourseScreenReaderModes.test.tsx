/**
 * The Course reader shows one thing at a time (#3327): a chapter, a Start Here
 * resource or a stage introduction. Opening any of them from anywhere replaces
 * whatever was open, the drawer marks only what is on screen, and Back lands on
 * the shelf rather than on something left underneath.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { act, fireEvent, render } from '@testing-library/react-native';
import { useSyncExternalStore, type ReactElement } from 'react';

import type { ContentItem, SiteResource, Stage } from '../../../api';
import type { RootTabParamList } from '../../../navigation/BottomTabs';
import CourseScreen from '../CourseScreen';
import { useStartHereStore } from '../startHereStore';

import { setActiveUser } from '@/storage/userScope';
import { settle } from '@/testing/asyncSettle';

const STAGE: Stage = {
  id: 1,
  title: 'Survival',
  subtitle: 'Active Yes-And-Ness',
  stage_number: 1,
  overview_url: 'https://example.com',
  category: 'foundation',
  aspect: 'body',
  spiral_dynamics_color: 'Beige',
  growing_up_stage: 'Archaic',
  divine_gender_polarity: 'neutral',
  relationship_to_free_will: 'reactive',
  free_will_description: 'Instinctual survival',
  is_unlocked: true,
  progress: 0,
};

const chapter = (id: number, title: string): ContentItem => ({
  id,
  title,
  content_type: 'chapter',
  release_day: 0,
  url: null,
  is_locked: false,
  is_read: false,
});

const resource = (slug: string, title: string, order: number): SiteResource => ({
  slug,
  title,
  description: '',
  url: `content://${slug}`,
  order,
  is_read: false,
});

const CHAPTER_TITLE = 'Beige One';
const RESOURCE_TITLE = 'Energy Scaffolding';
const INTRO_TITLE = 'Welcome to Beige';
const RESTORED_OFFSET = 300;

const body = (title: string) =>
  Promise.resolve({ title, content_type: 'chapter', body_markdown: `${title} in full.\n` });

jest.mock('@/context/AuthContext', () => require('./authContextTestKit'));

jest.mock('../../../api', () => ({
  captureSessionToken: () => 'e30.eyJzdWIiOiIxIiwiZXhwIjo0MTAyNDQ0ODAwfQ.signature',
  uiFlags: { get: () => Promise.resolve({ course_last_stage: 1 }) },
  stages: {
    listAll: () => Promise.resolve([STAGE]),
    programCalendar: () => Promise.resolve({ current_stage: 1 }),
  },
  course: {
    nextUnread: () => Promise.resolve(null),
    stageContentAll: () => Promise.resolve([chapter(11, CHAPTER_TITLE), chapter(12, 'Beige Two')]),
    stageProgress: () =>
      Promise.resolve({
        total_items: 2,
        read_items: 0,
        progress_percent: 0,
        next_unlock_day: null,
      }),
    markRead: jest.fn(),
    contentBody: (id: number) => body(id === 11 ? CHAPTER_TITLE : 'Beige Two'),
    startHereProgress: () =>
      Promise.resolve({
        total_items: 2,
        read_items: 0,
        progress_percent: 0,
        next_unlock_day: null,
      }),
    siteResources: () =>
      Promise.resolve([
        resource('about', 'About', 1),
        resource('energy-scaffolding', RESOURCE_TITLE, 2),
      ]),
    siteResourceBody: (slug: string) => body(slug === 'about' ? 'About' : RESOURCE_TITLE),
    stageIntro: () =>
      Promise.resolve({ stage: 1, id: 'intro', slug: 'intro', title: INTRO_TITLE, summary: null }),
    stageIntroBody: () => body(INTRO_TITLE),
  },
}));

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn(), setParams: jest.fn() }),
}));

/** Relays the screen's header-left drawer toggle into the rendered tree. */
const mockHeader: { left?: () => ReactElement; listeners: Set<() => void> } = {
  left: undefined,
  listeners: new Set(),
};
let mockRouteParams: RootTabParamList['Course'];
jest.mock('../../../navigation/hooks', () => ({
  useAppRoute: () => ({ key: 'Course-test', name: 'Course', params: mockRouteParams }),
  useAppNavigation: () => ({
    navigate: jest.fn(),
    setOptions: (options: { headerLeft?: () => ReactElement }) => {
      mockHeader.left = options.headerLeft;
      mockHeader.listeners.forEach((listener) => listener());
    },
  }),
}));

jest.mock('react-native-safe-area-context', () => {
  const ReactMod = require('react');
  return {
    SafeAreaView: ({ children }: { children: unknown }) =>
      ReactMod.createElement(ReactMod.Fragment, null, children),
    useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  };
});

const subscribeHeader = (onChange: () => void): (() => void) => {
  mockHeader.listeners.add(onChange);
  return () => mockHeader.listeners.delete(onChange);
};

const CourseWithHeader = (): ReactElement => {
  const headerLeft = useSyncExternalStore(subscribeHeader, () => mockHeader.left);
  return (
    <>
      {headerLeft === undefined ? null : headerLeft()}
      <CourseScreen />
    </>
  );
};

type Screen = ReturnType<typeof render>;
type Target = Parameters<typeof fireEvent.press>[0];

const press = async (target: Target): Promise<void> => {
  await act(async () => {
    fireEvent.press(target);
  });
  await settle();
};

const openCourse = async (): Promise<Screen> => {
  const screen = render(<CourseWithHeader />);
  await settle();
  return screen;
};

const openDrawer = async (screen: Screen): Promise<void> => {
  await press(screen.getByLabelText('Open Course menu'));
};

const openResourceFromDrawer = async (screen: Screen, title = RESOURCE_TITLE): Promise<void> => {
  await openDrawer(screen);
  await press(screen.getByLabelText(`Open ${title}`));
};

/** The one title the reader is headed by; throws if there is not exactly one reader. */
const readerTitle = (screen: Screen): unknown => {
  screen.getByTestId('chapter-reader');
  return screen.getByTestId('reader-sheet-title').props.children;
};

/** Which Start Here rows the open drawer marks as being read. */
const markedResources = (screen: Screen): string[] =>
  ['About', RESOURCE_TITLE].filter(
    (title) => screen.getByLabelText(`Open ${title}`).props.accessibilityState.selected,
  );

beforeEach(() => {
  mockRouteParams = { stageNumber: 1 };
  mockHeader.left = undefined;
  mockHeader.listeners.clear();
  setActiveUser(1);
  useStartHereStore.getState().reset();
});

describe('Course reader modes', () => {
  it('replaces an open chapter with the resource chosen in the drawer', async () => {
    const screen = await openCourse();
    await press(screen.getByTestId('content-card-11'));
    expect(readerTitle(screen)).toBe(CHAPTER_TITLE);

    await openResourceFromDrawer(screen);

    expect(readerTitle(screen)).toBe(RESOURCE_TITLE);
    await openDrawer(screen);
    expect(markedResources(screen)).toEqual([RESOURCE_TITLE]);
  });

  it('replaces an open resource with a chapter and stops marking the resource', async () => {
    const screen = await openCourse();
    await openResourceFromDrawer(screen);
    expect(readerTitle(screen)).toBe(RESOURCE_TITLE);

    await openDrawer(screen);
    await press(screen.getByTestId('course-drawer-chapter-11'));

    expect(readerTitle(screen)).toBe(CHAPTER_TITLE);
    await openDrawer(screen);
    expect(markedResources(screen)).toEqual([]);
  });

  it('replaces an open introduction with a resource, then with another resource', async () => {
    const screen = await openCourse();
    await press(screen.getByTestId('stage-intro-card'));
    expect(readerTitle(screen)).toBe(INTRO_TITLE);

    await openResourceFromDrawer(screen);
    expect(readerTitle(screen)).toBe(RESOURCE_TITLE);

    await openResourceFromDrawer(screen, 'About');
    expect(readerTitle(screen)).toBe('About');
  });

  it('goes Back to the shelf, not to the chapter the resource replaced', async () => {
    const screen = await openCourse();
    await press(screen.getByTestId('content-card-11'));
    await openResourceFromDrawer(screen);

    await press(screen.getByTestId('reader-back-button'));

    expect(screen.queryByTestId('chapter-reader')).toBeNull();
    expect(screen.getByTestId('content-list')).toBeTruthy();
  });

  it('spends a restored scroll position: the chapter reopens at its top after a resource', async () => {
    mockRouteParams = { stageNumber: 1, contentId: 11, scrollOffset: RESTORED_OFFSET };
    const screen = await openCourse();
    expect(screen.getByTestId('reader-markdown').props.contentOffset).toEqual({
      x: 0,
      y: RESTORED_OFFSET,
    });

    await openResourceFromDrawer(screen);
    expect(readerTitle(screen)).toBe(RESOURCE_TITLE);
    expect(screen.getByTestId('reader-markdown').props.contentOffset).toBeUndefined();

    await openDrawer(screen);
    await press(screen.getByTestId('course-drawer-chapter-11'));
    expect(readerTitle(screen)).toBe(CHAPTER_TITLE);
    expect(screen.getByTestId('reader-markdown').props.contentOffset).toBeUndefined();
  });

  it('keeps the chosen resource open after a warm return named the chapter already open', async () => {
    const screen = await openCourse();
    await press(screen.getByTestId('content-card-11'));
    // "Back to reading" from a passage note: the route now names the open chapter.
    mockRouteParams = { stageNumber: 1, contentId: 11, scrollOffset: RESTORED_OFFSET };
    screen.rerender(<CourseWithHeader />);
    await settle();

    await openResourceFromDrawer(screen);

    expect(readerTitle(screen)).toBe(RESOURCE_TITLE);
  });
});

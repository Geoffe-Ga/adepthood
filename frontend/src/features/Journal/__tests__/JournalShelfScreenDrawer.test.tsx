/* eslint-env jest */
// The Journal header drawer mounted from JournalShelfScreen: the toggle is
// installed via useScreenDrawer, entries fetch lazily on first open (the
// shelf's own initial journal.list call must not be mistaken for the
// drawer's), reopening is cached, and a row tap navigates (not pushes --
// unlike the entry-screen mount point) and closes the drawer.
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { useSyncExternalStore, type ReactElement } from 'react';

import type { JournalListResponse, JournalMessage, PromptDetail } from '@/api';
import type { VoiceReadinessT } from '@/api/schemas';
import { setActiveUser } from '@/storage/userScope';
import { settle } from '@/testing/asyncSettle';

const mockList = jest.fn() as jest.MockedFunction<
  (_p?: { search?: string; limit?: number; offset?: number }) => Promise<JournalListResponse>
>;
const mockPromptCurrent = jest.fn() as jest.MockedFunction<() => Promise<PromptDetail>>;
const mockVoiceReadiness = jest.fn<() => Promise<VoiceReadinessT>>();
const mockVaultConnection =
  jest.fn<
    () => Promise<{ connected: boolean; vault_url: string | null; mcp_address: string | null }>
  >();
const mockNavigate = jest.fn();

jest.mock('@/api', () => ({
  // The shelf's primary invitation asks what review is due; answer "none" so
  // the daily-page fallback runs through a real resolved null, not a caught
  // TypeError from a client this mock forgot.
  reflections: {
    due: jest.fn(() => Promise.resolve({ due: null })),
    current: jest.fn(() => Promise.resolve({ scopes: [] })),
  },
  journal: {
    list: (...a: unknown[]) => (mockList as unknown as (...x: unknown[]) => unknown)(...a),
    update: jest.fn(),
  },
  prompts: {
    current: (...a: unknown[]) =>
      (mockPromptCurrent as unknown as (...x: unknown[]) => unknown)(...a),
  },
  corpus: {
    voiceReadiness: (...a: unknown[]) =>
      (mockVoiceReadiness as unknown as (...x: unknown[]) => unknown)(...a),
  },
  vault: {
    connection: (...a: unknown[]) =>
      (mockVaultConnection as unknown as (...x: unknown[]) => unknown)(...a),
  },
}));

jest.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ userTimezone: 'UTC', token: 'x.eyJzdWIiOiIxIiwiZXhwIjo0MDAwMDAwMDAwfQ.y' }),
}));

const headerLeftStore: {
  current: (() => ReactElement) | undefined;
  listeners: Set<() => void>;
} = { current: undefined, listeners: new Set() };
const mockSetOptions = jest.fn((opts: { headerLeft?: () => ReactElement }) => {
  headerLeftStore.current = opts.headerLeft;
  headerLeftStore.listeners.forEach((listener) => listener());
});

jest.mock('@react-navigation/native', () => {
  const react = jest.requireActual('react') as {
    useEffect: (_cb: () => undefined | (() => void), _deps: unknown[]) => void;
  };
  return {
    useNavigation: () => ({ navigate: mockNavigate, setOptions: mockSetOptions }),
    useFocusEffect: (cb: () => undefined | (() => void)) => react.useEffect(cb, []),
  };
});

// The Notification Center's count reads five sources of its own; it has its
// own suite, so the shelf's suites pin only the number it shows.
let mockNotificationCount = 0;
jest.mock('../useNotificationCount', () => ({
  useNotificationCount: () => mockNotificationCount,
}));

jest.mock('../SearchBar', () => {
  const { TextInput } = require('react-native');
  const Stub = ({ onSearch }: { onSearch: (_q: string) => void }) => (
    <TextInput testID="shelf-search" onChangeText={onSearch} />
  );
  return { __esModule: true, default: Stub };
});
jest.mock('../StatTileRow', () => {
  const { View } = require('react-native');
  const Stub = () => <View testID="stat-tile-row-stub" />;
  return { __esModule: true, default: Stub };
});
jest.mock('@/features/Return/ReturnStack', () => {
  const { View } = require('react-native');
  const Stub = () => <View testID="return-stack-stub" />;
  return { __esModule: true, default: Stub };
});
jest.mock('@/features/Invitations/InvitationStack', () => {
  const { View } = require('react-native');
  const Stub = () => <View testID="invitation-stack-stub" />;
  return { __esModule: true, default: Stub };
});

const JournalShelfScreen = require('../JournalShelfScreen').default;

const subscribeHeaderLeft = (onChange: () => void): (() => void) => {
  headerLeftStore.listeners.add(onChange);
  return () => headerLeftStore.listeners.delete(onChange);
};

function ShelfScreenWithHeader(): ReactElement {
  const headerLeft = useSyncExternalStore(subscribeHeaderLeft, () => headerLeftStore.current);
  return (
    <>
      {headerLeft === undefined ? null : headerLeft()}
      <JournalShelfScreen />
    </>
  );
}

function entry(id: number, overrides: Partial<JournalMessage> = {}): JournalMessage {
  return {
    id,
    message: `Body of entry ${id}.`,
    sender: 'user',
    timestamp: '2026-06-01T00:00:00Z',
    tag: 'reflection' as JournalMessage['tag'],
    practice_session_id: null,
    user_practice_id: null,
    title: `Entry ${id}`,
    status: 'finished',
    updated_at: '2026-06-01T00:00:00Z',
    ...overrides,
  };
}

function page(items: JournalMessage[], hasMore = false): JournalListResponse {
  return { items, total: items.length, has_more: hasMore };
}

function prompt(overrides: Partial<PromptDetail> = {}): PromptDetail {
  return {
    week_number: 3,
    question: 'What did you notice this week?',
    has_responded: true,
    response: null,
    timestamp: null,
    ...overrides,
  };
}

beforeEach(() => {
  setActiveUser(1);
  jest.clearAllMocks();
  headerLeftStore.current = undefined;
  headerLeftStore.listeners.clear();
  mockList.mockResolvedValue(page([entry(1)]));
  mockPromptCurrent.mockResolvedValue(prompt());
  mockVaultConnection.mockResolvedValue({
    connected: true,
    vault_url: 'https://v.example',
    mcp_address: null,
  });
  mockVoiceReadiness.mockResolvedValue({
    ready: false,
    state: 'not_consented',
    message: 'Choose whether your journal can shape your reflections.',
    grounding_source: 'recent_entries',
    classified_fragment_count: 0,
  });
});

describe('Journal header drawer from JournalShelfScreen', () => {
  it('installs a header-left drawer toggle and opens the drawer on press', async () => {
    const { getByTestId, getByLabelText } = render(<ShelfScreenWithHeader />);
    await settle();
    expect(getByTestId('journal-shelf-card-1')).toBeTruthy();
    expect(mockSetOptions).toHaveBeenCalled();

    fireEvent.press(getByLabelText('Open Journal menu'));
    await settle();
    expect(getByTestId('screen-drawer')).toBeTruthy();
  });

  it('adds no drawer journal.list call on mount -- only the shelf load fires', async () => {
    const { getByTestId } = render(<ShelfScreenWithHeader />);
    await waitFor(() => expect(getByTestId('journal-shelf-card-1')).toBeTruthy());
    expect(mockList).toHaveBeenCalledTimes(1);
  });

  it('fetches entries once when the drawer first opens', async () => {
    const { getByTestId, getByLabelText } = render(<ShelfScreenWithHeader />);
    await settle();
    expect(getByTestId('journal-shelf-card-1')).toBeTruthy();

    fireEvent.press(getByLabelText('Open Journal menu'));
    await settle();
    expect(getByTestId('journal-drawer-entry-1')).toBeTruthy();

    expect(mockList).toHaveBeenCalledTimes(2); // 1 shelf load + 1 drawer open
  });

  it('does not refetch when the drawer is closed and reopened', async () => {
    const { getByTestId, getByLabelText, queryByTestId } = render(<ShelfScreenWithHeader />);
    await waitFor(() => expect(getByTestId('journal-shelf-card-1')).toBeTruthy());

    fireEvent.press(getByLabelText('Open Journal menu'));
    await waitFor(() => expect(getByTestId('journal-drawer-entry-1')).toBeTruthy());
    const callsAfterFirstOpen = mockList.mock.calls.length;

    await act(async () => {
      fireEvent.press(getByTestId('screen-drawer-scrim'));
    });
    expect(queryByTestId('screen-drawer')).toBeNull();

    fireEvent.press(getByLabelText('Open Journal menu'));
    expect(getByTestId('journal-drawer-entry-1')).toBeTruthy();
    expect(mockList).toHaveBeenCalledTimes(callsAfterFirstOpen);
  });

  it('navigates (not pushes) to the tapped entry and closes the drawer', async () => {
    mockList.mockResolvedValue(page([entry(1), entry(2)]));
    const { getByTestId, getByLabelText, queryByTestId } = render(<ShelfScreenWithHeader />);
    await waitFor(() => expect(getByTestId('journal-shelf-card-1')).toBeTruthy());

    fireEvent.press(getByLabelText('Open Journal menu'));
    await waitFor(() => expect(getByTestId('journal-drawer-entry-2')).toBeTruthy());

    await act(async () => {
      fireEvent.press(getByTestId('journal-drawer-entry-2'));
    });

    expect(mockNavigate).toHaveBeenCalledWith('JournalEntry', { entryId: 2 });
    expect(queryByTestId('screen-drawer')).toBeNull();
  });

  it('selects no row (the shelf has no current entry)', async () => {
    mockList.mockResolvedValue(page([entry(1)]));
    const { getByTestId, getByLabelText } = render(<ShelfScreenWithHeader />);
    await waitFor(() => expect(getByTestId('journal-shelf-card-1')).toBeTruthy());

    fireEvent.press(getByLabelText('Open Journal menu'));
    await waitFor(() => expect(getByTestId('journal-drawer-entry-1')).toBeTruthy());

    expect(getByTestId('journal-drawer-entry-1').props.accessibilityState.selected).toBe(false);
  });

  it('starts a blank entry and closes the drawer from New entry', async () => {
    const { getByTestId, getByLabelText, queryByTestId } = render(<ShelfScreenWithHeader />);
    await waitFor(() => expect(getByTestId('journal-shelf-card-1')).toBeTruthy());

    fireEvent.press(getByLabelText('Open Journal menu'));
    await waitFor(() => expect(getByTestId('journal-drawer-new-entry')).toBeTruthy());

    await act(async () => {
      fireEvent.press(getByTestId('journal-drawer-new-entry'));
    });

    expect(mockNavigate).toHaveBeenCalledWith('JournalEntry');
    expect(queryByTestId('screen-drawer')).toBeNull();
  });

  it('navigates to JournalPhotograph when Photograph is tapped in the drawer', async () => {
    const { getByTestId, getByLabelText } = render(<ShelfScreenWithHeader />);
    await waitFor(() => expect(getByTestId('journal-shelf-card-1')).toBeTruthy());

    fireEvent.press(getByLabelText('Open Journal menu'));
    await waitFor(() => expect(getByTestId('journal-photograph-entry')).toBeTruthy());

    await act(async () => {
      fireEvent.press(getByTestId('journal-photograph-entry'));
    });

    expect(mockNavigate).toHaveBeenCalledWith('JournalPhotograph');
  });

  it('opens the Voice Drafts shelf from the drawer and closes the drawer behind it', async () => {
    const { getByTestId, getByLabelText, queryByTestId } = render(<ShelfScreenWithHeader />);
    await waitFor(() => expect(getByTestId('journal-shelf-card-1')).toBeTruthy());

    fireEvent.press(getByLabelText('Open Journal menu'));
    await waitFor(() => expect(getByTestId('journal-drawer-voice-drafts')).toBeTruthy());

    await act(async () => {
      fireEvent.press(getByTestId('journal-drawer-voice-drafts'));
    });

    // A plain push, with no readiness lookup and nothing to resolve first: the
    // shelf is a place, not a decision.
    expect(mockNavigate).toHaveBeenCalledWith('VoiceDrafts');
    expect(queryByTestId('screen-drawer')).toBeNull();
  });

  it('opens the vault dashboard from the drawer and closes the drawer behind it', async () => {
    const { getByTestId, getByLabelText, queryByTestId } = render(<ShelfScreenWithHeader />);
    await waitFor(() => expect(getByTestId('journal-shelf-card-1')).toBeTruthy());

    fireEvent.press(getByLabelText('Open Journal menu'));
    await waitFor(() => expect(getByTestId('journal-drawer-vault-dashboard')).toBeTruthy());

    await act(async () => {
      fireEvent.press(getByTestId('journal-drawer-vault-dashboard'));
    });

    // A plain door for every account (#3794): no vault lookup stands in front
    // of it, because the dashboard says for itself when nothing is connected.
    expect(mockNavigate).toHaveBeenCalledWith('VaultDashboard');
    expect(queryByTestId('screen-drawer')).toBeNull();
  });

  it('opens Write a review from the drawer and closes the drawer behind it', async () => {
    const { getByTestId, getByLabelText, queryByTestId } = render(<ShelfScreenWithHeader />);
    await waitFor(() => expect(getByTestId('journal-shelf-card-1')).toBeTruthy());

    fireEvent.press(getByLabelText('Open Journal menu'));
    await waitFor(() => expect(getByTestId('journal-drawer-promoted-quotes')).toBeTruthy());

    await act(async () => {
      fireEvent.press(getByTestId('journal-drawer-promoted-quotes'));
    });

    expect(mockNavigate).toHaveBeenCalledWith('PromotedQuotes');
    expect(queryByTestId('screen-drawer')).toBeNull();
  });

  it('opens the Notification Center from the drawer and closes the drawer behind it', async () => {
    const { getByTestId, getByLabelText, queryByTestId } = render(<ShelfScreenWithHeader />);
    await waitFor(() => expect(getByTestId('journal-shelf-card-1')).toBeTruthy());

    fireEvent.press(getByLabelText('Open Journal menu'));
    await waitFor(() => expect(getByTestId('drawer-nav-Prompts')).toBeTruthy());

    await act(async () => {
      fireEvent.press(getByTestId('drawer-nav-Prompts'));
    });

    expect(mockNavigate).toHaveBeenCalledWith('Tabs', { screen: 'Prompts' });
    expect(queryByTestId('screen-drawer')).toBeNull();
  });

  it('keeps Corpus upload in the drawer and routes an undecided account to consent', async () => {
    const { getByTestId, getByLabelText, queryByTestId } = render(<ShelfScreenWithHeader />);
    await waitFor(() => expect(getByTestId('journal-shelf-card-1')).toBeTruthy());
    const callsBeforeDrawerPress = mockVoiceReadiness.mock.calls.length;

    fireEvent.press(getByLabelText('Open Journal menu'));
    fireEvent.press(getByTestId('journal-drawer-corpus'));

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('CorpusConsent'));
    expect(mockVoiceReadiness).toHaveBeenCalledTimes(callsBeforeDrawerPress + 1);
    expect(queryByTestId('screen-drawer')).toBeNull();
  });

  it('routes a consented account with no vault from the shelf to where its corpus would live', async () => {
    mockVaultConnection.mockResolvedValue({ connected: false, vault_url: null, mcp_address: null });
    mockVoiceReadiness.mockResolvedValue({
      ready: false,
      state: 'gathering',
      message: 'Your voice is still taking shape.',
      grounding_source: 'corpus',
      classified_fragment_count: 2,
    });
    const { getByTestId, getByLabelText } = render(<ShelfScreenWithHeader />);
    await waitFor(() => expect(getByTestId('journal-shelf-card-1')).toBeTruthy());

    fireEvent.press(getByLabelText('Open Journal menu'));
    fireEvent.press(getByTestId('journal-drawer-corpus'));

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('VaultSettings'));
    expect(mockNavigate).not.toHaveBeenCalledWith('SeedCorpus');
  });

  it('coalesces corpus presses and cancels a held route when the drawer closes', async () => {
    let releaseReadiness: (_value: VoiceReadinessT) => void = () => undefined;
    const heldReadiness = new Promise<VoiceReadinessT>((resolve) => {
      releaseReadiness = resolve;
    });
    const { getByTestId, getByLabelText } = render(<ShelfScreenWithHeader />);
    await waitFor(() => expect(getByTestId('journal-shelf-card-1')).toBeTruthy());
    mockVoiceReadiness.mockClear();
    mockVoiceReadiness.mockReturnValue(heldReadiness);

    fireEvent.press(getByLabelText('Open Journal menu'));
    fireEvent.press(getByTestId('journal-drawer-corpus'));
    fireEvent.press(getByTestId('journal-drawer-corpus'));
    expect(mockVoiceReadiness).toHaveBeenCalledTimes(1);
    fireEvent.press(getByTestId('screen-drawer-scrim'));

    await act(async () => {
      releaseReadiness({
        ready: false,
        state: 'not_consented',
        message: 'Choose whether your journal can shape your reflections.',
        grounding_source: 'recent_entries',
        classified_fragment_count: 0,
      });
      await heldReadiness;
    });
    expect(mockNavigate).not.toHaveBeenCalledWith('CorpusConsent');
    expect(mockNavigate).not.toHaveBeenCalledWith('SeedCorpus');
  });

  it('keeps a failed corpus door actionable and explains that another press retries', async () => {
    const { getByTestId, getByLabelText, getByRole, queryByTestId } = render(
      <ShelfScreenWithHeader />,
    );
    await waitFor(() => expect(getByTestId('journal-shelf-card-1')).toBeTruthy());
    mockVoiceReadiness.mockRejectedValueOnce(new Error('offline'));

    fireEvent.press(getByLabelText('Open Journal menu'));
    fireEvent.press(getByTestId('journal-drawer-corpus'));

    await waitFor(() =>
      expect(getByRole('alert').props.children).toBe(
        "Couldn't open your writing just now. Check your connection and try again.",
      ),
    );
    expect(queryByTestId('screen-drawer')).toBeTruthy();
    expect(getByTestId('journal-drawer-corpus').props.accessibilityLabel).toContain('try again');

    fireEvent.press(getByTestId('journal-drawer-corpus'));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('CorpusConsent'));
  });

  it('cancels a held corpus route when its screen host unmounts', async () => {
    let releaseReadiness: (_value: VoiceReadinessT) => void = () => undefined;
    const heldReadiness = new Promise<VoiceReadinessT>((resolve) => {
      releaseReadiness = resolve;
    });
    const result = render(<ShelfScreenWithHeader />);
    await waitFor(() => expect(result.getByTestId('journal-shelf-card-1')).toBeTruthy());
    mockVoiceReadiness.mockClear();
    mockVoiceReadiness.mockReturnValue(heldReadiness);

    fireEvent.press(result.getByLabelText('Open Journal menu'));
    fireEvent.press(result.getByTestId('journal-drawer-corpus'));
    result.unmount();

    await act(async () => {
      releaseReadiness({
        ready: false,
        state: 'not_consented',
        message: 'Choose whether your journal can shape your reflections.',
        grounding_source: 'recent_entries',
        classified_fragment_count: 0,
      });
      await heldReadiness;
    });
    expect(mockNavigate).not.toHaveBeenCalledWith('CorpusConsent');
    expect(mockNavigate).not.toHaveBeenCalledWith('SeedCorpus');
  });
});

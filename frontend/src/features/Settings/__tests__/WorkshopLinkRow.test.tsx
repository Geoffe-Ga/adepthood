/* eslint-env jest */
/**
 * Settings › Account › Workshop account (#4058): offered only where the server
 * says so, linked through the Workshop's own sign-in, unlinked after one ask.
 */
import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

import { ApiError, setTokenGetter } from '@/api';
import {
  WORKSHOP_LINK_DESCRIPTION,
  WORKSHOP_LINK_FAILED,
  WORKSHOP_LINK_LABEL,
  WORKSHOP_LINKED_DESCRIPTION,
  WORKSHOP_LINKING_DESCRIPTION,
  WORKSHOP_UNLINK_FAILED,
  WORKSHOP_UNLINK_GUARANTEE,
  WORKSHOP_UNLINK_HEADING,
} from '@/features/Settings/workshopLinkCopy';
import WorkshopLinkRow from '@/features/Settings/WorkshopLinkRow';
import { setActiveUser } from '@/storage/userScope';

interface Offer {
  authorization_endpoint: string;
  client_id: string;
}
interface Status {
  available: boolean;
  linked: boolean;
  sign_in: Offer | null;
}
type PromptResult = { type: string; params?: Record<string, string>; error?: { code: string } };

const OFFER: Offer = {
  authorization_endpoint: 'https://workshop.example/oauth/authorize',
  client_id: 'client-1',
};
const REQUEST = {
  codeVerifier: 'the-secret-for-this-attempt',
  redirectUri: 'https://app.example/workshop-link',
};

const mockRead = jest.fn<() => Promise<Status>>();
const mockLink = jest.fn<(_signIn: unknown, _token?: string) => Promise<void>>();
const mockUnlink = jest.fn<(_token?: string) => Promise<void>>();
jest.mock('@/api', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/api'),
  workshopLink: {
    read: () => mockRead(),
    link: (signIn: unknown, token?: string) => mockLink(signIn, token),
    unlink: (token?: string) => mockUnlink(token),
  },
}));

const mockPrompt = jest.fn<() => Promise<PromptResult>>();
const mockUseAuthRequest = jest.fn((_config: unknown, _discovery: unknown) => [
  REQUEST,
  null,
  mockPrompt,
]);
jest.mock('expo-auth-session', () => ({
  makeRedirectUri: ({ path }: { path: string }) => `https://app.example/${path}`,
  useAuthRequest: (config: unknown, discovery: unknown) => mockUseAuthRequest(config, discovery),
}));

const ROW = 'settings-row-workshop';
const ERROR = 'workshop-link-error';
const DIALOG = 'workshop-unlink-confirm';
const token = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(
  JSON.stringify({ sub: '1', exp: 4102444800 }),
).toString('base64url')}.signature`;

beforeEach(() => {
  jest.clearAllMocks();
  setActiveUser(1);
  setTokenGetter(() => token);
  mockRead.mockResolvedValue({ available: true, linked: false, sign_in: OFFER });
  mockLink.mockResolvedValue(undefined);
  mockUnlink.mockResolvedValue(undefined);
  mockPrompt.mockResolvedValue({ type: 'success', params: { code: 'one-time' } });
});

afterEach(() => {
  setActiveUser(null);
  setTokenGetter(null);
});

async function pressRow(screen: ReturnType<typeof render>): Promise<void> {
  const row = await screen.findByTestId(ROW);
  await act(async () => {
    fireEvent.press(row);
  });
}

describe('whether the row is there', () => {
  it.each([
    ['linking is not available', { available: false, linked: false, sign_in: null }],
    ['there is no way to start linking', { available: true, linked: false, sign_in: null }],
  ])('is absent when %s', async (_why, status) => {
    mockRead.mockResolvedValue(status);
    const screen = render(<WorkshopLinkRow />);
    await act(async () => undefined);
    expect(mockRead).toHaveBeenCalledTimes(1);
    expect(screen.toJSON()).toBeNull();
  });

  it('is absent while the answer is out, and when none comes', async () => {
    mockRead.mockRejectedValue(new Error('offline'));
    const screen = render(<WorkshopLinkRow />);
    expect(screen.toJSON()).toBeNull();
    await act(async () => undefined);
    expect(screen.toJSON()).toBeNull();
  });

  it('names the account and says what linking does', async () => {
    const screen = render(<WorkshopLinkRow />);
    expect(await screen.findByText(WORKSHOP_LINK_LABEL)).toBeTruthy();
    expect(screen.getByText(WORKSHOP_LINK_DESCRIPTION)).toBeTruthy();
  });

  it('stays there, linked, when a new link could not be started', async () => {
    mockRead.mockResolvedValue({ available: true, linked: true, sign_in: null });
    const screen = render(<WorkshopLinkRow />);
    expect(await screen.findByText(WORKSHOP_LINKED_DESCRIPTION)).toBeTruthy();
  });
});

describe('linking', () => {
  it("asks for no more than who the person is, at the Workshop's own page", async () => {
    const screen = render(<WorkshopLinkRow />);
    await screen.findByTestId(ROW);
    expect(mockUseAuthRequest).toHaveBeenLastCalledWith(
      {
        clientId: OFFER.client_id,
        redirectUri: 'https://app.example/workshop-link',
        scopes: ['openid'],
      },
      { authorizationEndpoint: OFFER.authorization_endpoint },
    );
  });

  it('hands the finished sign-in to the server and shows the link', async () => {
    const screen = render(<WorkshopLinkRow />);
    await pressRow(screen);
    expect(mockLink).toHaveBeenCalledWith(
      {
        code: 'one-time',
        code_verifier: REQUEST.codeVerifier,
        redirect_uri: REQUEST.redirectUri,
      },
      token,
    );
    expect(screen.getByText(WORKSHOP_LINKED_DESCRIPTION)).toBeTruthy();
    expect(screen.queryByTestId(ERROR)).toBeNull();
  });

  it('says it is on its way, and a second press starts nothing', async () => {
    let finish: (_result: PromptResult) => void = () => undefined;
    mockPrompt.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const screen = render(<WorkshopLinkRow />);
    await pressRow(screen);
    expect(screen.getByText(WORKSHOP_LINKING_DESCRIPTION)).toBeTruthy();
    await pressRow(screen);
    expect(mockPrompt).toHaveBeenCalledTimes(1);
    await act(async () => finish({ type: 'dismiss' }));
    expect(screen.getByText(WORKSHOP_LINK_DESCRIPTION)).toBeTruthy();
  });

  it.each([
    ['a closed window', { type: 'dismiss' }],
    ['a cancelled sheet', { type: 'cancel' }],
    ['Cancel on the Workshop page', { type: 'error', error: { code: 'access_denied' } }],
    [
      'Cancel reported only on the address',
      { type: 'success', params: { error: 'access_denied' } },
    ],
  ])('%s links nothing and is not called a failure', async (_what, result) => {
    mockPrompt.mockResolvedValue(result);
    const screen = render(<WorkshopLinkRow />);
    await pressRow(screen);
    expect(mockLink).not.toHaveBeenCalled();
    expect(screen.queryByTestId(ERROR)).toBeNull();
    expect(screen.getByText(WORKSHOP_LINK_DESCRIPTION)).toBeTruthy();
  });

  it.each([
    ['a refusal by the Workshop', { type: 'error', error: { code: 'invalid_request' } }],
    ['an answer with no code', { type: 'success', params: {} }],
  ])('%s says nothing was linked', async (_what, result) => {
    mockPrompt.mockResolvedValue(result);
    const screen = render(<WorkshopLinkRow />);
    await pressRow(screen);
    expect(mockLink).not.toHaveBeenCalled();
    expect(screen.getByTestId(ERROR)).toHaveTextContent(WORKSHOP_LINK_FAILED);
  });

  it('a window that never opened says so and can be tried again', async () => {
    mockPrompt.mockRejectedValueOnce(new Error('blocked'));
    const screen = render(<WorkshopLinkRow />);
    await pressRow(screen);
    expect(screen.getByTestId(ERROR)).toHaveTextContent(WORKSHOP_LINK_FAILED);
    await pressRow(screen);
    expect(screen.getByText(WORKSHOP_LINKED_DESCRIPTION)).toBeTruthy();
    expect(screen.queryByTestId(ERROR)).toBeNull();
  });

  it('a Workshop account linked elsewhere is named as that', async () => {
    mockLink.mockRejectedValue(new ApiError(409, 'workshop_account_in_use'));
    const screen = render(<WorkshopLinkRow />);
    await pressRow(screen);
    expect(screen.getByTestId(ERROR)).toHaveTextContent(/another Adepthood account/u);
    expect(screen.getByText(WORKSHOP_LINK_DESCRIPTION)).toBeTruthy();
  });

  it('a link made on another device since is read again', async () => {
    mockRead
      .mockResolvedValueOnce({ available: true, linked: false, sign_in: OFFER })
      .mockResolvedValue({ available: true, linked: true, sign_in: OFFER });
    mockLink.mockRejectedValue(new ApiError(409, 'workshop_account_already_linked'));
    const screen = render(<WorkshopLinkRow />);
    await pressRow(screen);
    await waitFor(() => expect(screen.getByText(WORKSHOP_LINKED_DESCRIPTION)).toBeTruthy());
    expect(screen.getByTestId(ERROR)).toHaveTextContent(/different Workshop account/u);
  });

  it('a sign-in that comes back after signing out is not sent for anyone', async () => {
    let finish: (_result: PromptResult) => void = () => undefined;
    mockPrompt.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const screen = render(<WorkshopLinkRow />);
    await pressRow(screen);
    await act(async () => {
      setActiveUser(2);
      finish({ type: 'success', params: { code: 'one-time' } });
    });
    expect(mockLink).not.toHaveBeenCalled();
  });
});

describe('unlinking', () => {
  beforeEach(() => {
    mockRead.mockResolvedValue({ available: true, linked: true, sign_in: OFFER });
  });

  it('asks once, saying what is kept, before anything is sent', async () => {
    const screen = render(<WorkshopLinkRow />);
    await pressRow(screen);
    expect(screen.getByText(WORKSHOP_UNLINK_HEADING)).toBeTruthy();
    expect(screen.getByText(WORKSHOP_UNLINK_GUARANTEE)).toBeTruthy();
    expect(mockUnlink).not.toHaveBeenCalled();
    fireEvent.press(screen.getByTestId(`${DIALOG}-cancel`));
    expect(screen.queryByTestId(DIALOG)).toBeNull();
    expect(mockUnlink).not.toHaveBeenCalled();
  });

  it('removes the link and offers it again', async () => {
    const screen = render(<WorkshopLinkRow />);
    await pressRow(screen);
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${DIALOG}-accept`));
    });
    expect(mockUnlink).toHaveBeenCalledWith(token);
    expect(screen.queryByTestId(DIALOG)).toBeNull();
    expect(screen.getByText(WORKSHOP_LINK_DESCRIPTION)).toBeTruthy();
  });

  it('a second accept in the same moment sends nothing more', async () => {
    let finish: () => void = () => undefined;
    mockUnlink.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const screen = render(<WorkshopLinkRow />);
    await pressRow(screen);
    const accept = screen.getByTestId(`${DIALOG}-accept`);
    await act(async () => {
      fireEvent.press(accept);
      fireEvent.press(accept);
    });
    expect(mockUnlink).toHaveBeenCalledTimes(1);
    await act(async () => finish());
  });

  it.each([
    ['a failure', new Error('offline'), WORKSHOP_UNLINK_FAILED],
    ['the last way in', new ApiError(409, 'only_way_to_sign_in'), /only way to sign in/u],
  ])('%s keeps the question open and says why', async (_what, failure, words) => {
    mockUnlink.mockRejectedValue(failure);
    const screen = render(<WorkshopLinkRow />);
    await pressRow(screen);
    await act(async () => {
      fireEvent.press(screen.getByTestId(`${DIALOG}-accept`));
    });
    expect(screen.getByTestId(`${DIALOG}-error`)).toHaveTextContent(words);
    expect(screen.getByText(WORKSHOP_LINKED_DESCRIPTION)).toBeTruthy();
  });
});

/* global describe, it, expect, beforeEach, jest */
import { act, fireEvent, render, within } from '@testing-library/react-native';
import React from 'react';

import {
  MANAGED_STORAGE_ACCESS,
  MANAGED_STORAGE_OPERATOR_ACCESS,
  PUBLISHED_MANAGED_VAULT_SAFEGUARDS,
  managedStorageLimit,
} from '../managedVaultAccessCopy';
import PrivateVaultActivationScreen from '../PrivateVaultActivationScreen';
import {
  HIGHER_SELF_GAIN,
  VAULT_ACTIVATION_CONSENT_HEADING,
  VAULT_ACTIVATION_TITLE,
  VAULT_SORTING_CHOICE,
  VAULT_TITLE,
} from '../vaultCopy';

import { vaultActivation, type VaultActivation } from '@/api';
import { settle } from '@/testing/asyncSettle';
import { expectNavigationOwnsTitle, watchFocusMoves } from '@/testing/navigationOwnsTitle';

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

jest.mock('@/api', () => {
  const actual = jest.requireActual('@/api');
  return {
    ...actual,
    vaultActivation: {
      status: jest.fn(),
      activate: jest.fn(),
      retry: jest.fn(),
      recover: jest.fn(),
    },
  };
});

const mockStatus = vaultActivation.status as jest.MockedFunction<typeof vaultActivation.status>;
const mockActivate = vaultActivation.activate as jest.MockedFunction<
  typeof vaultActivation.activate
>;
const mockRetry = vaultActivation.retry as jest.MockedFunction<typeof vaultActivation.retry>;
const mockRecover = vaultActivation.recover as jest.MockedFunction<typeof vaultActivation.recover>;

const INACTIVE: VaultActivation = {
  active: false,
  state: 'inactive',
  new_activation_available: true,
  recovery_available: false,
  retryable: false,
  failure_reason: null,
  credential_received: false,
  attested_confidential: null,
  custody_mode: null,
};
const PROVISIONING: VaultActivation = {
  ...INACTIVE,
  active: true,
  state: 'provisioning',
};
const READY: VaultActivation = {
  ...PROVISIONING,
  state: 'ready',
  credential_received: true,
  attested_confidential: false,
  custody_mode: 'provider_managed',
};
const navigation = { goBack: jest.fn() };

async function renderActivation(status: VaultActivation = INACTIVE) {
  mockStatus.mockResolvedValue(status);
  const view = render(<PrivateVaultActivationScreen navigation={navigation} />);
  await settle();
  expect(view.queryByTestId('activation-loading')).toBeNull();
  return view;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockActivate.mockResolvedValue(PROVISIONING);
  mockRetry.mockResolvedValue(PROVISIONING);
  mockRecover.mockResolvedValue({ ...PROVISIONING, state: 'deleting' });
});

describe('provider-managed vault activation choice', () => {
  it('renders an honest low-friction unavailable state with no activation control', async () => {
    const view = await renderActivation({ ...INACTIVE, new_activation_available: false });

    expect(view.getByTestId('managed-vault-unavailable')).toBeTruthy();
    expect(view.getByText(/not available for this account yet/u)).toBeTruthy();
    expect(view.getByText(/journal is complete without it/u)).toBeTruthy();
    expect(view.queryByTestId('continue-vault-activation')).toBeNull();
    expect(view.queryByTestId('activate-private-vault')).toBeNull();
  });

  it('opens with the cross-platform custody boundary and no ceremony controls', async () => {
    const view = await renderActivation();

    expect(view.getByText(/optional storage/iu)).toBeTruthy();
    expect(view.getByText('Adepthood is complete without managed storage.')).toBeTruthy();
    expect(view.getByText(/Fly holds the keys/u)).toBeTruthy();
    expect(view.getByTestId('activation-operator-access')).toHaveTextContent(
      `${MANAGED_STORAGE_OPERATOR_ACCESS} They are Fly, and anyone with enough access at Adepthood or at Creek (the software behind it). It is not hidden from them.`,
    );
    expect(view.getByTestId('activation-access-limit')).toHaveTextContent(
      managedStorageLimit(PUBLISHED_MANAGED_VAULT_SAFEGUARDS),
    );
    expect(
      view.getByText(
        /Entries you mark Intimate stay in Adepthood and are never sent to managed storage or to any AI\. Setting it up does not change that\./u,
      ),
    ).toBeTruthy();
    expect(view.queryByTestId('vault-passphrase-input')).toBeNull();
    expect(view.queryByTestId('vault-recovery-once')).toBeNull();
    expect(mockActivate).not.toHaveBeenCalled();
  });

  it('says what saying yes gives, and that a vault is not that yes, before the custody notice (#3003)', async () => {
    const view = await renderActivation();
    const intro = within(view.getByTestId('activation-intro'));
    const order = intro
      .getAllByTestId(/^activation-/u)
      .map((node) => node.props.testID as string)
      .filter((testID) => testID !== 'activation-intro');

    expect(view.getByTestId('activation-higher-self-gain')).toHaveTextContent(HIGHER_SELF_GAIN);
    expect(view.getByTestId('activation-sorting-choice')).toHaveTextContent(VAULT_SORTING_CHOICE);
    expect(order.slice(0, 3)).toEqual([
      'activation-higher-self-gain',
      'activation-sorting-choice',
      'activation-custody-notice',
    ]);
    expect(view.getByText('Adepthood is complete without managed storage.')).toBeTruthy();
  });

  it('names the settings screen it returns to by the name it now has (#3007)', async () => {
    const view = await renderActivation();

    expect(view.getByTestId('cancel-vault-activation').props.accessibilityLabel).toBe(
      `Not now, return to ${VAULT_TITLE}`,
    );
  });

  it('returns to settings without allocating when declined', async () => {
    const view = await renderActivation();

    fireEvent.press(view.getByTestId('cancel-vault-activation'));

    expect(navigation.goBack).toHaveBeenCalledTimes(1);
    expect(mockActivate).not.toHaveBeenCalled();
  });

  it('requires an explicit action after explaining unattended restart custody', async () => {
    const view = await renderActivation();

    fireEvent.press(view.getByTestId('continue-vault-activation'));
    expect(view.getByText(/holds the keys that open it/u)).toBeTruthy();
    expect(view.getByText(/never be asked to make or keep a key yourself/u)).toBeTruthy();
    expect(mockActivate).not.toHaveBeenCalled();

    await act(async () => fireEvent.press(view.getByTestId('activate-private-vault')));

    expect(mockActivate).toHaveBeenCalledTimes(1);
    expect(view.getByTestId('activation-progress')).toBeTruthy();
  });

  it('keeps a failed allocation optional and explains that journaling is unaffected', async () => {
    mockActivate.mockRejectedValue(new Error('offline'));
    const view = await renderActivation();
    fireEvent.press(view.getByTestId('continue-vault-activation'));

    await act(async () => fireEvent.press(view.getByTestId('activate-private-vault')));

    expect(
      view.getByText('We could not start setting up your storage. Your journal still works.'),
    ).toBeTruthy();
    expect(view.getByTestId('cancel-vault-activation')).toBeTruthy();
  });
});

describe('resumable progress and honest custody', () => {
  it('restores direct provisioning progress without any ceremony surface', async () => {
    const view = await renderActivation(PROVISIONING);

    expect(view.getByTestId('activation-progress')).toBeTruthy();
    expect(view.queryByTestId('vault-passphrase-input')).toBeNull();
    expect(view.queryByTestId('complete-vault-ceremony')).toBeNull();
    expect(view.getByText(/You can keep journaling while this finishes/u)).toBeTruthy();
  });

  it('offers a retry only for a retryable failure', async () => {
    const failed: VaultActivation = {
      ...PROVISIONING,
      state: 'failed',
      retryable: true,
      failure_reason: 'provider_unavailable',
    };
    const view = await renderActivation(failed);

    await act(async () => fireEvent.press(view.getByTestId('retry-vault-activation')));

    expect(mockRetry).toHaveBeenCalledTimes(1);
    expect(view.getByTestId('activation-progress')).toBeTruthy();
  });

  it('keeps a failed retry honest and available for another attempt', async () => {
    const failed: VaultActivation = {
      ...PROVISIONING,
      state: 'failed',
      retryable: true,
      failure_reason: 'provider_unavailable',
    };
    mockRetry.mockRejectedValue(new Error('still offline'));
    const view = await renderActivation(failed);

    await act(async () => fireEvent.press(view.getByTestId('retry-vault-activation')));

    expect(view.getByText('That did not go through. Try again when you are ready.')).toBeTruthy();
    expect(view.getByTestId('retry-vault-activation')).toBeTruthy();
  });

  it('offers confirmed cleanup instead of retry for a terminal failed allocation', async () => {
    const failed: VaultActivation = {
      ...PROVISIONING,
      state: 'failed',
      retryable: false,
      failure_reason: 'provider_rejected',
      recovery_available: true,
    };
    const view = await renderActivation(failed);

    expect(view.getByText(/has to be cleared away before storage is set up afresh/u)).toBeTruthy();
    await act(async () => fireEvent.press(view.getByTestId('recover-vault-activation')));

    expect(mockRecover).toHaveBeenCalledTimes(1);
    expect(mockRetry).not.toHaveBeenCalled();
    expect(view.getByText(/Clearing away the setup that did not finish/u)).toBeTruthy();
    expect(view.getByText(/may take up to 24 hours/u)).toBeTruthy();
    expect(view.getByText(/leave this page and return later/u)).toBeTruthy();
    expect(view.getByText(/journal remains available/u)).toBeTruthy();
  });

  it('gives a safe next step when Creek refuses cleanup permanently', async () => {
    const failed: VaultActivation = {
      ...PROVISIONING,
      state: 'failed',
      retryable: false,
      failure_reason: 'internal_error',
      recovery_available: false,
    };

    const view = await renderActivation(failed);

    expect(view.getByText(/Get in touch with support before trying again/u)).toBeTruthy();
    expect(view.queryByTestId('retry-vault-activation')).toBeNull();
    expect(view.queryByTestId('recover-vault-activation')).toBeNull();
  });

  it('renders explicit provider-managed truth at readiness', async () => {
    const view = await renderActivation(READY);

    expect(view.getByText('Your managed storage is ready.')).toBeTruthy();
    expect(view.getByText(/keys the hosting company \(Fly\) holds/u)).toBeTruthy();
    expect(
      view.getByText(
        /Fly, and people with enough access at Adepthood or at Creek \(the software behind it\), can read what is stored there\./u,
      ),
    ).toBeTruthy();
    expect(view.getByText(/not sealed off from the people who run it/u)).toBeTruthy();
    expect(
      view.getByText(/Entries you mark Intimate stay in Adepthood and never go there/u),
    ).toBeTruthy();
  });

  it.each(['provider_managed', 'wrapped_artifact_only', null] as const)(
    'claims storage custody at readiness, never a working model (%s, #3062)',
    async (custodyMode) => {
      const view = await renderActivation({ ...READY, custody_mode: custodyMode });

      // A ready vault is storage that answered its health probe; it proves no
      // inference, so the card may not say anything about a model.
      const words = within(view.getByTestId('activation-ready'))
        .getAllByText(/./u)
        .map((node) => String(node.props.children))
        .join(' ');
      expect(words).not.toBe('');
      expect(words).not.toMatch(/\bmodel\b|\blocal\b|\bAI\b/u);
    },
  );

  it('does not reinterpret a retired wrapped artifact as user-held custody', async () => {
    const view = await renderActivation({ ...READY, custody_mode: 'wrapped_artifact_only' });

    expect(view.getByText(/set up under an older arrangement/u)).toBeTruthy();
    expect(view.getByText(/there is no key of yours to recover/u)).toBeTruthy();
  });

  it('keeps a failed status read from blocking the journal', async () => {
    mockStatus.mockRejectedValue(new Error('offline'));
    const view = render(<PrivateVaultActivationScreen navigation={navigation} />);

    await settle();
    expect(view.getByTestId('activation-load-error')).toBeTruthy();
    expect(view.getByText(/Your journal still works/u)).toBeTruthy();
  });
});

/** The stack header's title for this screen, as `RootStack.tsx` sets it. */
const NAV_TITLE = VAULT_ACTIVATION_TITLE;
/** The paraphrase the body used to paint under it (#2995). */
const RETIRED_BODY_TITLE = 'Create your managed Corpus';
const EYEBROW = 'OPTIONAL STORAGE';
const LEAD = 'Managed storage in the cloud, just for your account, set up only when you choose.';

describe('the consent stage names what it sets up (#3824, #3825)', () => {
  const renderAtConsent = async (): Promise<Awaited<ReturnType<typeof renderActivation>>> => {
    const view = await renderActivation();
    fireEvent.press(view.getByTestId('continue-vault-activation'));
    return view;
  };

  it('pins the two names word for word', () => {
    expect(VAULT_ACTIVATION_TITLE).toBe('Set up managed storage');
    expect(VAULT_ACTIVATION_CONSENT_HEADING).toBe('Set up isolated storage');
  });

  it('says who can read it, and how to avoid that, in the card that asks for the yes (#3890)', async () => {
    const view = await renderAtConsent();
    const card = within(view.getByTestId('activation-consent'));

    expect(card.getByTestId('activation-consent-operator-access')).toHaveTextContent(
      MANAGED_STORAGE_ACCESS,
    );
  });

  it('heads the consent card with exactly that heading', async () => {
    const view = await renderAtConsent();
    const card = within(view.getByTestId('activation-consent'));

    expect(card.getByText('Set up isolated storage')).toBeTruthy();
  });

  it('labels the consent button with the screen title, word for word', async () => {
    const view = await renderAtConsent();

    expect(view.getByTestId('activate-private-vault')).toHaveTextContent(VAULT_ACTIVATION_TITLE);
  });
});

describe('PrivateVaultActivationScreen — navigation owns the title (#2962)', () => {
  // Not the consent stage: its primary button is labelled NAV_TITLE, which is
  // an action, not a second title.
  it.each([
    ['intro', INACTIVE],
    ['unavailable', { ...INACTIVE, new_activation_available: false }],
  ] as const)(
    'paints no body title under the stack header on the %s stage, adds no header, and moves no focus',
    async (_stage, status) => {
      const focus = watchFocusMoves();
      const view = await renderActivation(status);

      expect(view.queryByText(RETIRED_BODY_TITLE)).toBeNull();
      expect(view.queryAllByRole('header')).toHaveLength(0);
      expectNavigationOwnsTitle(view, NAV_TITLE);
      focus.expectNone();
    },
  );

  it('keeps the eyebrow and lead as ordinary text', async () => {
    const view = await renderActivation();

    expect(view.getByText(EYEBROW).props.accessibilityRole).toBeUndefined();
    expect(view.getByText(LEAD).props.accessibilityRole).toBeUndefined();
  });
});

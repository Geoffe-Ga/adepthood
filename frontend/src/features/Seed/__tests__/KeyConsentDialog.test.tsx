/* global describe, it, expect, jest, beforeEach */
/**
 * The once-per-upload question about the owner's own key (#3815): what it
 * says, that it is asked only when a key is saved and the vault would spend
 * it, and that each answer reaches the caller once.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';

import { KeyConsentDialog } from '../KeyConsentDialog';
import { useKeyConsent, type KeyConsentOccasion } from '../useKeyConsent';

import { uploadKeyVendor } from '@/api';
import { keyConsentCopy } from '@/features/Journal/vaultKeyCopy';

jest.mock('@/api', () => ({ uploadKeyVendor: jest.fn() }));

const mockVendor = uploadKeyVendor as jest.MockedFunction<typeof uploadKeyVendor>;

beforeEach(() => {
  mockVendor.mockReset();
});

describe('keyConsentCopy', () => {
  it('names the vendor, the writing, the Intimate exclusion and who pays, for an upload', () => {
    const copy = keyConsentCopy('anthropic', 'upload');
    expect(copy.title).toBe('Use your own Anthropic key for this upload?');
    expect(copy.body).toBe(
      'Your Corpus will send the writing in this upload to Anthropic to sort it. Intimate writing is never sent. Without your key, sorting waits for AI.',
    );
    expect(copy.cost).toBe('Your key pays for it, not your BotMason messages.');
    expect(copy.confirm).toBe('Use my key');
    expect(copy.decline).toBe('Not now');
  });

  it('says the same for a sort pressed again from its row', () => {
    const copy = keyConsentCopy('openai', 'retry');
    expect(copy.title).toBe('Use your own OpenAI key to sort your writing?');
    expect(copy.body).toBe(
      'Your Corpus will send the writing it has not sorted yet to OpenAI to sort it. Intimate writing is never sent. Without your key, sorting waits for AI.',
    );
  });

  it('says what the voice pass sends, for a Voice row pressed again', () => {
    const copy = keyConsentCopy('anthropic', 'voice');
    expect(copy.title).toBe('Use your own Anthropic key to learn your voice?');
    expect(copy.body).toBe(
      'Your Corpus will send passages of your writing to Anthropic so it can learn how you write. Intimate writing is never sent. Without your key, Voice waits for AI.',
    );
    expect(copy.cost).toBe('Your key pays for it, not your BotMason messages.');
  });

  it.each<KeyConsentOccasion>(['upload', 'retry', 'voice'])(
    'never names where the Corpus is kept (%s)',
    (occasion) => {
      const all = Object.values(keyConsentCopy('anthropic', occasion)).join(' ');
      expect(all).not.toMatch(/vault|creek/iu);
    },
  );
});

describe('KeyConsentDialog', () => {
  it('renders nothing while hidden', () => {
    render(<KeyConsentDialog prompt={null} onAnswer={jest.fn()} />);
    expect(screen.queryByTestId('key-consent-dialog')).toBeNull();
  });

  it('answers yes and no with its two buttons', () => {
    const onAnswer = jest.fn();
    render(
      <KeyConsentDialog prompt={{ vendor: 'anthropic', occasion: 'upload' }} onAnswer={onAnswer} />,
    );
    expect(screen.getByText('Use your own Anthropic key for this upload?')).toBeTruthy();
    fireEvent.press(screen.getByRole('button', { name: 'Use my key' }));
    fireEvent.press(screen.getByRole('button', { name: 'Not now' }));
    expect(onAnswer.mock.calls).toEqual([[true], [false]]);
  });
});

/** A host that asks once and shows the answer. */
function Host({ occasion }: { occasion: KeyConsentOccasion }): React.JSX.Element {
  const consent = useKeyConsent(occasion);
  const [answer, setAnswer] = React.useState<string>('unasked');
  return (
    <>
      <Text
        testID="ask"
        onPress={() => {
          void consent.ask().then((yes) => setAnswer(String(yes)));
        }}
      >
        ask
      </Text>
      <Text testID="answer">{answer}</Text>
      {consent.dialog}
    </>
  );
}

async function ask(): Promise<void> {
  await act(async () => {
    fireEvent.press(screen.getByTestId('ask'));
    await Promise.resolve();
  });
}

describe('useKeyConsent', () => {
  it('answers no without asking when there is no key the vault would spend', async () => {
    mockVendor.mockResolvedValue(null);
    render(<Host occasion="upload" />);
    await ask();
    expect(screen.queryByTestId('key-consent-dialog')).toBeNull();
    expect(screen.getByTestId('answer').props.children).toBe('false');
  });

  it('asks, and answers yes on "Use my key"', async () => {
    mockVendor.mockResolvedValue('anthropic');
    render(<Host occasion="upload" />);
    await ask();
    expect(screen.getByTestId('key-consent-dialog')).toBeTruthy();
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Use my key' }));
      await Promise.resolve();
    });
    expect(screen.queryByTestId('key-consent-dialog')).toBeNull();
    expect(screen.getByTestId('answer').props.children).toBe('true');
  });

  it('answers no on "Not now"', async () => {
    mockVendor.mockResolvedValue('openai');
    render(<Host occasion="retry" />);
    await ask();
    expect(screen.getByText('Use your own OpenAI key to sort your writing?')).toBeTruthy();
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Not now' }));
      await Promise.resolve();
    });
    expect(screen.getByTestId('answer').props.children).toBe('false');
  });

  it('answers a pending question no when the host goes away', async () => {
    mockVendor.mockResolvedValue('anthropic');
    let answered: boolean | null = null;
    function Leaving(): React.JSX.Element {
      const { ask: askOnce, dialog } = useKeyConsent('upload');
      React.useEffect(() => {
        void askOnce().then((yes) => {
          answered = yes;
        });
      }, [askOnce]);
      return <>{dialog}</>;
    }
    const view = render(<Leaving />);
    await act(async () => {
      await Promise.resolve();
    });
    view.unmount();
    await act(async () => {
      await Promise.resolve();
    });
    expect(answered).toBe(false);
  });
});

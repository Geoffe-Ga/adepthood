/* eslint-env jest */
import { jest, describe, it, expect } from '@jest/globals';
import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';

import {
  RESONANCE_EXPLAINER_CHOICE,
  RESONANCE_EXPLAINER_WHAT,
  resonanceExplainerCost,
} from '../resonanceExplainerCopy';
import ResonanceExplainerDialog, {
  type ResonanceExplainerDialogProps,
} from '../ResonanceExplainerDialog';
import { KEY_ASK_ACTION, KEY_ASK_ACTION_A11Y, KEY_ASK_LEAD } from '../resonanceKeyAskCopy';

/**
 * The one ask a writer with no vault and no key meets on Get Resonance (#4001).
 *
 * Owner decision, 2026-12-22, option (c): key only. A reflection needs AI, so
 * the note asks for the writer's own AI key and offers nothing else in its
 * place -- no token pack (credits cannot yet pay for a writer with no vault),
 * and no no-AI stand-in. Declining stays one tap, and is never framed as failure.
 */

const KEY_NEEDED_COST = resonanceExplainerCost(false, null);
const KEY_PAYS_COST = resonanceExplainerCost(true, null);

function renderDialog(overrides: Partial<ResonanceExplainerDialogProps> = {}) {
  const props: ResonanceExplainerDialogProps = {
    visible: true,
    cost: KEY_NEEDED_COST,
    continueDisabled: true,
    dontShowAgain: false,
    onToggleDontShowAgain: jest.fn(),
    onContinue: jest.fn(),
    onCancel: jest.fn(),
    keyNeeded: true,
    onOpenSettings: jest.fn(),
    ...overrides,
  };
  return { ...render(<ResonanceExplainerDialog {...props} />), props };
}

describe('resonanceKeyAskCopy (DRAFT pending owner review)', () => {
  it('asks for an AI key in the drafted words', () => {
    expect(KEY_ASK_LEAD).toBe('A reflection needs AI. Add your own AI key to get one.');
    expect(KEY_ASK_ACTION).toBe('Add your AI key');
    expect(KEY_ASK_ACTION_A11Y).toBe('Add your AI key in Settings');
  });

  it('offers no purchase and makes no privacy, locality or custody promise', () => {
    for (const line of [KEY_ASK_LEAD, KEY_ASK_ACTION, KEY_ASK_ACTION_A11Y]) {
      expect(line).not.toMatch(/token|pack|gumroad|buy|purchase|credit|botmason/iu);
      expect(line).not.toMatch(/private|privacy|device|local|never leaves|stays|yours alone/iu);
    }
  });
});

describe('ResonanceExplainerDialog — a writer with no vault and no key', () => {
  it('shows one ask with one action, the way to add an AI key', () => {
    const view = renderDialog();

    expect(view.getByTestId('resonance-key-ask')).toHaveTextContent(KEY_ASK_LEAD);
    const action = view.getByTestId('resonance-explainer-open-settings');
    expect(action).toHaveTextContent(KEY_ASK_ACTION);
    expect(action.props.accessibilityRole).toBe('button');
    expect(action.props.accessibilityLabel).toBe(KEY_ASK_ACTION_A11Y);
    expect(action.props.accessibilityState.disabled).toBe(false);
    expect(view.queryByTestId('resonance-explainer-continue')).toBeNull();
  });

  it('takes the writer to Settings from the action', () => {
    const view = renderDialog();

    fireEvent.press(view.getByTestId('resonance-explainer-open-settings'));

    expect(view.props.onOpenSettings).toHaveBeenCalledTimes(1);
    expect(view.props.onContinue).not.toHaveBeenCalled();
  });

  it('keeps declining one tap away', () => {
    const view = renderDialog();

    fireEvent.press(view.getByTestId('resonance-explainer-cancel'));

    expect(view.props.onCancel).toHaveBeenCalledTimes(1);
  });

  it('shows no token pack, no stand-in, and no disclosure of a pass that cannot run', () => {
    const view = renderDialog();
    const card = view.getByTestId('resonance-explainer-card');

    expect(card).not.toHaveTextContent(/token|pack|gumroad|buy|purchase|credit/iu);
    expect(card).not.toHaveTextContent(/your own passages|matching words|word match/iu);
    expect(view.queryByTestId('resonance-explainer-what')).toBeNull();
    expect(view.queryByTestId('resonance-explainer-cost')).toBeNull();
    expect(view.queryByTestId('resonance-explainer-choice')).toBeNull();
    expect(view.queryByTestId('resonance-explainer-dont-show')).toBeNull();
    expect(card).not.toHaveTextContent(KEY_NEEDED_COST);
  });
});

describe('ResonanceExplainerDialog — a writer a payer can fund sees today’s disclosure', () => {
  it('keeps the full disclosure and Continue, with no key ask', () => {
    const view = renderDialog({ keyNeeded: false, cost: KEY_PAYS_COST, continueDisabled: false });

    expect(view.getByTestId('resonance-explainer-what')).toHaveTextContent(
      RESONANCE_EXPLAINER_WHAT,
    );
    expect(view.getByTestId('resonance-explainer-cost')).toHaveTextContent(KEY_PAYS_COST);
    expect(view.getByTestId('resonance-explainer-choice')).toHaveTextContent(
      RESONANCE_EXPLAINER_CHOICE,
    );
    expect(view.getByTestId('resonance-explainer-dont-show')).toBeTruthy();
    expect(view.getByTestId('resonance-explainer-continue')).toHaveTextContent('Continue');
    expect(view.queryByTestId('resonance-key-ask')).toBeNull();
    expect(view.queryByTestId('resonance-explainer-open-settings')).toBeNull();
  });
});

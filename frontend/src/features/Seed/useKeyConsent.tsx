/**
 * Ask the owner, once per press, whether it may spend their own AI key (#3815).
 *
 * ``ask()`` answers ``false`` at once -- and shows nothing -- unless a key is
 * saved and the storage that keeps the Corpus would spend its vendor; otherwise
 * it opens {@link KeyConsentDialog} and answers with the owner's choice. The
 * answer lives only in the promise it resolves: nothing is stored, so the next
 * upload, or the next Retry, asks again. A question still open when its screen
 * goes away is answered no, so no press is left waiting on a dialog nobody can
 * see.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';

import { KeyConsentDialog, type KeyConsentPrompt } from './KeyConsentDialog';

import { uploadKeyVendor } from '@/api';
import type { KeyConsentOccasion } from '@/features/Journal/vaultKeyCopy';

export type { KeyConsentOccasion };

/** The question's handle: ask it, and the dialog to render while it is open. */
export interface KeyConsent {
  ask: () => Promise<boolean>;
  dialog: React.JSX.Element;
}

/** Ask about the owner's key for ``occasion``; render ``dialog`` where it may open. */
export function useKeyConsent(occasion: KeyConsentOccasion): KeyConsent {
  const [prompt, setPrompt] = useState<KeyConsentPrompt | null>(null);
  const pending = useRef<((_useKey: boolean) => void) | null>(null);
  const mounted = useRef(true);

  const answer = useCallback((useKey: boolean) => {
    const resolve = pending.current;
    pending.current = null;
    if (mounted.current) setPrompt(null);
    resolve?.(useKey);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      answer(false);
    };
  }, [answer]);

  const ask = useCallback(async (): Promise<boolean> => {
    const vendor = await uploadKeyVendor();
    if (vendor === null || !mounted.current) return false;
    // A question already open is answered no before this one takes its place.
    pending.current?.(false);
    return new Promise<boolean>((resolve) => {
      pending.current = resolve;
      setPrompt({ vendor, occasion });
    });
  }, [occasion]);

  return { ask, dialog: <KeyConsentDialog prompt={prompt} onAnswer={answer} /> };
}

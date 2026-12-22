/**
 * The words of the one ask a writer with no vault and no AI key meets when
 * they press Get Resonance (#4001).
 *
 * DRAFT -- pending owner review. Every line here is a draft the owner has not
 * yet signed off; change it here and nowhere else.
 *
 * Owner decision, 2026-12-22, option (c): key only. A reflection needs AI, so
 * without a key the app asks for one and offers nothing in its place: no
 * word-matching or other no-AI stand-in, and no token pack, since credits do
 * not yet pay for a writer with no vault (ADR 0009 item 12). A token-pack
 * action waits for its own issue.
 *
 * The ask states what is needed and nothing more. It makes no promise about
 * privacy, where the writing is processed, or who holds the key; any such
 * wording is the owner's to write.
 */

/** The ask itself. */
export const KEY_ASK_LEAD = 'A reflection needs AI. Add your own AI key to get one.';

/** The one action: the existing API-key Settings route. */
export const KEY_ASK_ACTION = 'Add your AI key';
export const KEY_ASK_ACTION_A11Y = 'Add your AI key in Settings';

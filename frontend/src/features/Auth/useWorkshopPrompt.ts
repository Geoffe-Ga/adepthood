/**
 * Opening the Workshop's own sign-in page and reading what comes back (#4058,
 * ADR 0016). Settings uses it to link an account and the log-in screens use it to
 * sign in with one.
 *
 * What comes back is a one-time code. The app cannot use it and does not try: it
 * hands it to the server, with the secret this attempt was started with, and the
 * server learns from Clerk who signed in. ``expo-auth-session`` makes that secret
 * and the state that ties the answer to this attempt; an answer carrying another
 * state comes back as an error, never as a code.
 */
import { makeRedirectUri, useAuthRequest } from 'expo-auth-session';
import * as WebBrowser from 'expo-web-browser';
import { useCallback } from 'react';

import type { WorkshopSignIn, WorkshopSignInOffer } from '@/api';

// On web the Workshop's page opens in a window of its own, which comes back to
// this app and has to hand its result to the window that opened it. Must run at
// module scope, before any component mounts.
WebBrowser.maybeCompleteAuthSession();

/**
 * Where the Workshop sends people back to: a path on this web address, or the
 * app's own scheme on a phone. Both are registered with Clerk (DEPLOYMENT.md),
 * for signing in as much as for linking, so it is named for neither here.
 */
const RETURN_PATH = 'workshop-link';

/** Who the person is, and nothing else about them. */
const SCOPES = ['openid'];

/** What the Workshop reports when somebody turns back: a choice, not a failure. */
const DECLINED_CODE = 'access_denied';

type AuthRequest = NonNullable<ReturnType<typeof useAuthRequest>[0]>;
type SignInResult = Awaited<ReturnType<ReturnType<typeof useAuthRequest>[2]>>;

/** What came back from the Workshop's page. */
export type WorkshopOutcome =
  { kind: 'signed-in'; signIn: WorkshopSignIn } | { kind: 'turned-back' } | { kind: 'failed' };

const TURNED_AROUND: WorkshopOutcome = { kind: 'turned-back' };

/** Read the result; ``success`` only means the Workshop's page came back at all. */
function outcomeOf(result: SignInResult, request: AuthRequest): WorkshopOutcome {
  if (result.type !== 'success' && result.type !== 'error') return TURNED_AROUND;
  if ((result.error?.code ?? result.params?.error) === DECLINED_CODE) return TURNED_AROUND;
  const code = result.type === 'success' ? result.params.code : undefined;
  if (code === undefined || request.codeVerifier === undefined) return { kind: 'failed' };
  return {
    kind: 'signed-in',
    signIn: {
      code,
      code_verifier: request.codeVerifier,
      redirect_uri: request.redirectUri,
    },
  };
}

/**
 * Open the Workshop's sign-in and say how it ended. ``null`` for the moment it
 * takes to make this attempt's secret: a page opened without it could not finish.
 */
export function useWorkshopPrompt(
  offer: WorkshopSignInOffer,
): (() => Promise<WorkshopOutcome>) | null {
  const [request, , promptAsync] = useAuthRequest(
    {
      clientId: offer.client_id,
      redirectUri: makeRedirectUri({ path: RETURN_PATH }),
      scopes: SCOPES,
    },
    { authorizationEndpoint: offer.authorization_endpoint },
  );
  const prompt = useCallback(async (): Promise<WorkshopOutcome> => {
    if (request === null) return { kind: 'failed' };
    return outcomeOf(await promptAsync(), request);
  }, [promptAsync, request]);
  return request === null ? null : prompt;
}

/**
 * The ``PracticeDetail`` route (#3570): the details screen, or an honest page
 * when the address names no practice.
 *
 * In-app navigation always passes a numeric id, but the route also has a web
 * address, and ``parsePracticeIdParam`` turns a malformed or missing id into
 * ``undefined``. Asking the server for that would only fail in a way "Retry"
 * could never fix, so the page says so and offers the Practice tab instead --
 * or, where the person turned Practice off, just the way back to the screens
 * they kept (#3073). A well-formed id that names no practice the account may
 * see is still the details screen's own load error.
 */
import { Compass } from 'lucide-react-native';
import React, { useCallback } from 'react';

import { useScreenEnabled } from './useScreenFlags';

import { Button } from '@/components/Button';
import { EmptyState } from '@/components/feedback/EmptyState';
import {
  PracticeDetailScreen,
  type PracticeDetailScreenProps,
} from '@/features/Practice/screens/PracticeDetailScreen';

export const PRACTICE_LINK_INVALID_TITLE = "This link doesn't open a practice";
export const PRACTICE_LINK_INVALID_BODY =
  'The address may be incomplete. Your practices are all on the Practice tab.';
export const PRACTICE_LINK_INVALID_CTA = 'Go to Practice';
/** The same page where Practice is off: it names no screen the person cannot open. */
export const PRACTICE_LINK_INVALID_BODY_PRACTICE_OFF = 'The address may be incomplete.';
export const PRACTICE_LINK_INVALID_CTA_PRACTICE_OFF = 'Go back';

function InvalidPracticeLink({
  navigation,
}: Pick<PracticeDetailScreenProps, 'navigation'>): React.JSX.Element {
  const practiceShown = useScreenEnabled('enable_practices');
  // The tabs are the bottom of the stack, standing on a screen that is still shown.
  const leave = useCallback(() => {
    if (practiceShown) navigation.popTo('Tabs', { screen: 'Practice' });
    else navigation.popToTop();
  }, [navigation, practiceShown]);
  return (
    <EmptyState
      icon={Compass}
      title={PRACTICE_LINK_INVALID_TITLE}
      body={practiceShown ? PRACTICE_LINK_INVALID_BODY : PRACTICE_LINK_INVALID_BODY_PRACTICE_OFF}
      cta={
        <Button
          label={practiceShown ? PRACTICE_LINK_INVALID_CTA : PRACTICE_LINK_INVALID_CTA_PRACTICE_OFF}
          onPress={leave}
          testID="practice-link-invalid-cta"
        />
      }
      testID="practice-link-invalid"
    />
  );
}

export function PracticeDetailRoute(props: PracticeDetailScreenProps): React.JSX.Element {
  // Typed as always present, but a deep link can arrive without one.
  const params = props.route.params as
    Partial<PracticeDetailScreenProps['route']['params']> | undefined;
  if (params?.practiceId === undefined)
    return <InvalidPracticeLink navigation={props.navigation} />;
  return <PracticeDetailScreen {...props} />;
}

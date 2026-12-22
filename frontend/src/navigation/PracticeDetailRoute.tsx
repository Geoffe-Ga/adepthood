/**
 * The ``PracticeDetail`` route (#3570): the details screen, or an honest page
 * when the address names no practice.
 *
 * In-app navigation always passes a numeric id, but the route also has a web
 * address, and ``parsePracticeIdParam`` turns a malformed or missing id into
 * ``undefined``. Asking the server for that would only fail in a way "Retry"
 * could never fix, so the page says so and offers the Practice tab instead. A
 * well-formed id that names no practice the account may see is still the
 * details screen's own load error.
 */
import { Compass } from 'lucide-react-native';
import React, { useCallback } from 'react';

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

function InvalidPracticeLink({
  navigation,
}: Pick<PracticeDetailScreenProps, 'navigation'>): React.JSX.Element {
  const goToPractice = useCallback(
    () => navigation.popTo('Tabs', { screen: 'Practice' }),
    [navigation],
  );
  return (
    <EmptyState
      icon={Compass}
      title={PRACTICE_LINK_INVALID_TITLE}
      body={PRACTICE_LINK_INVALID_BODY}
      cta={
        <Button
          label={PRACTICE_LINK_INVALID_CTA}
          onPress={goToPractice}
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

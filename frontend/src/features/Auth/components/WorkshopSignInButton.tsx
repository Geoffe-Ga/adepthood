import React from 'react';
import { Text, View, type StyleProp, type ViewStyle } from 'react-native';

import { authStyles } from '../auth.styles';
import { useWorkshopSignIn } from '../useWorkshopSignIn';

import type { WorkshopSignInOffer } from '@/api';
import { Button } from '@/components/Button';

const LABEL = 'Sign in with Workshop';

interface WorkshopSignInButtonProps {
  offer: WorkshopSignInOffer;
  style?: StyleProp<ViewStyle>;
}

/**
 * Signing in with a linked Workshop account, and the one place its refusal is
 * said. For people who have an Adepthood account already, so it is offered where
 * they log in and never where a new account is made.
 */
export function WorkshopSignInButton({
  offer,
  style,
}: WorkshopSignInButtonProps): React.JSX.Element {
  const { submitting, error, signIn } = useWorkshopSignIn(offer);
  return (
    <View style={style}>
      <Button
        busy={submitting}
        label={LABEL}
        onPress={signIn}
        testID="workshop-sign-in"
        variant="secondary"
      />
      {error === null ? null : (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          style={[authStyles.error, authStyles.workshopError]}
          testID="workshop-sign-in-error"
        >
          {error}
        </Text>
      )}
    </View>
  );
}

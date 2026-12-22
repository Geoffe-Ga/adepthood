import React from 'react';
import { Text } from 'react-native';

import { authStyles as styles } from './auth.styles';
import { AuthBrandBand } from './AuthBrandBand';
import { AuthScreenContainer } from './AuthScreenContainer';
import { AuthErrorBanner } from './components/AuthErrorBanner';
import { EmailField } from './components/EmailField';
import { LicenseKeyField } from './components/LicenseKeyField';
import { PasswordField } from './components/PasswordField';
import { REQUIRED_FIELD_HINT } from './requiredFieldValidation';
import { SocialAuthButtons } from './SocialAuthButtons';
import { useSignupForm } from './useSignupForm';
import type { SignupForm } from './useSignupForm';

import { AppLink } from '@/components/AppLink';
import { Button } from '@/components/Button';
import { GUMROAD_HELP_URL } from '@/config';

/** The field the guard names; the message quotes it back to the user. */
const EMAIL_FIELD = 'email';

interface Props {
  navigation: { navigate: (_screen: string) => void };
  /**
   * Optional so callers that only pass ``navigation`` still type-check. A
   * supplied ``licenseKey`` seeds the field — the seam a post-purchase deep
   * link or a later social-auth flow reuses.
   */
  route?: { params?: { licenseKey?: string } };
}

interface SignupFieldsProps {
  form: SignupForm;
}

function SignupFields({ form }: SignupFieldsProps): React.JSX.Element {
  return (
    <>
      <EmailField
        accessibilityLabel="Email"
        accessibilityHint={form.missing.has(EMAIL_FIELD) ? REQUIRED_FIELD_HINT : undefined}
        style={styles.inputSpacing}
        value={form.email}
        onChangeText={form.setEmail}
      />
      <PasswordField
        accessibilityLabel="Password"
        style={styles.inputSpacing}
        value={form.password}
        onChangeText={form.setPassword}
      />
      <PasswordField
        accessibilityLabel="Confirm password"
        style={styles.inputSpacing}
        placeholder="Confirm Password"
        value={form.confirmPassword}
        onChangeText={form.setConfirmPassword}
      />
      <LicenseKeyField
        error={form.licenseError}
        helpHref={GUMROAD_HELP_URL}
        value={form.licenseKey}
        onChangeText={form.setLicenseKey}
        returnKeyType="go"
        onSubmitEditing={form.handleSignup}
      />
    </>
  );
}

interface SignupActionsProps {
  onSignup: () => void;
  onNavigateLogin: () => void;
  submitting: boolean;
}

function SignupActions({ onSignup, onNavigateLogin, submitting }: SignupActionsProps) {
  return (
    <>
      <Button
        accessibilityLabel="Create account"
        style={styles.buttonSpacing}
        onPress={onSignup}
        disabled={submitting}
        busy={submitting}
        testID="signup-submit"
        label={submitting ? 'Creating account...' : 'Sign Up'}
      />
      <AppLink accessibilityLabel="Go to log-in screen" onPress={onNavigateLogin}>
        <Text style={styles.link}>
          Already have an account? <Text style={styles.linkBold}>Log In</Text>
        </Text>
      </AppLink>
    </>
  );
}

export default function SignupScreen({ navigation, route }: Props) {
  const form = useSignupForm(route?.params?.licenseKey ?? '');

  return (
    <AuthScreenContainer testID="signup">
      <AuthBrandBand />
      <Text style={styles.title}>Begin</Text>
      <Text style={styles.lead}>Create your account and start the practice.</Text>
      <SignupFields form={form} />
      <AuthErrorBanner message={form.error} testID="signup-error" />
      <SignupActions
        onSignup={form.handleSignup}
        onNavigateLogin={() => navigation.navigate('Login')}
        submitting={form.submitting}
      />
      {/* Below the primary action on purpose: an offered option, not a push. */}
      <SocialAuthButtons />
    </AuthScreenContainer>
  );
}

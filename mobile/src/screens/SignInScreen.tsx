// The PWA's sign-in (app/src/signin.ts), for one household address: its profile picker (the members the gateway lists,
// with a password step for members who have one and a single tap for members marked passwordless), and sign-in by name
// and password for a member the picker does not list (Jellyfin's hidden users), the first screen when it lists nobody.
// Sign-in is always by name (POST /Users/AuthenticateByName), never by a user's ID. Every message is fixed text. On a
// household that asks for its password first, the household password step comes before the picker, and the picker
// offers to sign this phone out of the household.
//
// This screen is only a view of the sign-in controller (src/session/signin-controller.ts), which the session provider
// owns: the step, the profiles, what is in flight, the message and a 429's hold are all the controller's, so a screen
// the router or a setup link puts in this one's place shows the same. The screen keeps only what is typed in its
// fields, each step's own, so nothing typed is carried to another step.
import { useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { HouseholdAddress } from '../api/address';
import { useSession } from '../session/SessionProvider';
import type { SignInController, SignInNotice, SignInStep, SignInView } from '../session/signin-controller';
import type { Profile } from '../signin/signin-api';
import { HOUSEHOLD_TEXT, initials, SIGNIN_ERROR_TEXT, SIGNIN_NAME_TEXT } from '../signin/wording';
import { Body, Button, Field, Heading, Message, Page } from '../ui';
import { colors, layout, radii, spacing, typography } from '@/theme';

function noticeText(notice: SignInNotice | undefined, step: SignInStep['kind']): string {
  if (notice === undefined) return '';
  if (notice === 'sign_out_failed') return HOUSEHOLD_TEXT.signOutFailed;
  if (notice === 'name_missing') return SIGNIN_NAME_TEXT.missing;
  // The name form's refusal cannot say whether the name or the password was wrong.
  if (notice === 'invalid' && step === 'name') return SIGNIN_NAME_TEXT.invalid;
  return SIGNIN_ERROR_TEXT[notice];
}

interface StepProps {
  signin: SignInController;
  view: SignInView;
  /** An operation is in flight: the other actions wait. */
  busy: boolean;
  where: ReactNode;
  changeLink: ReactNode;
  deviceAction: ReactNode;
  intro: (signedOut: string, again: string) => string;
  message: string;
}

export function SignInScreen({ address, expired }: { address: HouseholdAddress; expired: boolean }) {
  const { signin, changeHousehold } = useSession();
  const view = useSyncExternalStore(signin.subscribe, signin.getSnapshot, signin.getSnapshot);

  // Before the first paint, so a screen never shows an earlier visit's step for a frame.
  useLayoutEffect(() => {
    void signin.enter(address);
  }, [signin, address]);

  const step: SignInStep = view.address?.origin === address.origin ? view.step : { kind: 'loading' };
  const busy = view.operation !== undefined;
  const props: StepProps = {
    signin,
    view,
    busy,
    where: <Body>{address.host}</Body>,
    changeLink: <Button label="Change household" secondary disabled={busy} onPress={() => void changeHousehold()} />,
    deviceAction: view.marked ? (
      <Button label={HOUSEHOLD_TEXT.signOutDevice} secondary disabled={busy} onPress={() => void signin.signOutDevice()} />
    ) : null,
    intro: (signedOut, again) => (expired ? again : signedOut),
    message: noticeText(view.notice, step.kind),
  };

  switch (step.kind) {
    case 'loading':
      return (
        <Page>
          <Heading title="Sign in" intro="Loading…" />
          {props.where}
        </Page>
      );
    case 'failed':
      return (
        <Page>
          <Heading title="Sign in" />
          {props.where}
          <Message text={SIGNIN_ERROR_TEXT[step.problem]} />
          <Button label="Try again" disabled={view.held} onPress={() => void signin.retry()} />
          {props.changeLink}
        </Page>
      );
    case 'household':
      return <HouseholdStep {...props} again={step.again || expired} />;
    case 'picker':
      return <PickerStep {...props} />;
    case 'password':
      return <PasswordStep key={step.profile.id} {...props} address={address} profile={step.profile} />;
    case 'name':
      return <NameStep {...props} />;
  }
}

function HouseholdStep({ signin, view, busy, where, changeLink, message, again }: StepProps & { again: boolean }) {
  // Its own state, never Jellyfin's password field; emptied as it is sent, and gone with the step.
  const [password, setPassword] = useState('');
  // Emptied only when the controller took it (refused, e.g. on hold, nothing was sent and what was typed stays).
  const submit = () => {
    if (signin.unlock(password) !== false) setPassword('');
  };
  return (
    <Page>
      <Heading title={HOUSEHOLD_TEXT.title} intro={again ? HOUSEHOLD_TEXT.introAgain : HOUSEHOLD_TEXT.intro} />
      {where}
      <Field
        label={HOUSEHOLD_TEXT.field}
        value={password}
        onChangeText={setPassword}
        onSubmitEditing={submit}
        editable={!busy}
        secureTextEntry
        autoComplete="current-password"
        textContentType="password"
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="go"
        autoFocus
      />
      <Message text={message} />
      <Button label={view.operation === 'unlock' ? HOUSEHOLD_TEXT.submitting : HOUSEHOLD_TEXT.submit} disabled={view.held || busy} onPress={submit} />
      {changeLink}
    </Page>
  );
}

function PickerStep({ signin, view, busy, where, changeLink, deviceAction, intro, message }: StepProps) {
  const blocked = busy || view.held;
  return (
    <Page>
      <Heading title="Sign in" intro={intro('Choose your profile to sign in.', 'Your sign-in has expired. Choose your profile to sign in again.')} />
      {where}
      <View style={styles.profiles}>
        {view.profiles.map((profile) => (
          <Pressable
            key={profile.id}
            accessibilityRole="button"
            accessibilityLabel={profile.name}
            accessibilityState={{ disabled: blocked }}
            disabled={blocked}
            onPress={() => void signin.choose(profile)}
            style={({ pressed }) => [styles.profile, (pressed || blocked) && styles.dimmed]}
          >
            <View style={styles.avatar} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
              <Text style={styles.avatarText}>{initials(profile.name)}</Text>
            </View>
            <Text style={styles.profileName} numberOfLines={2}>
              {profile.name}
            </Text>
          </Pressable>
        ))}
      </View>
      <Message text={message} />
      {/* Jellyfin leaves hidden members off the list; they, and anyone who prefers to, sign in by name. */}
      <Button label="Sign in with a different name" secondary disabled={busy} onPress={() => signin.showName()} />
      {deviceAction}
      {changeLink}
    </Page>
  );
}

function PasswordStep({ signin, view, busy, where, message, address, profile }: StepProps & { address: HouseholdAddress; profile: Profile }) {
  const [password, setPassword] = useState('');
  const submit = () => {
    // For the profile and address this form was drawn for; emptied once taken, so only that one call holds the password.
    if (signin.submitPassword(address, profile, password) !== false) setPassword('');
  };
  return (
    <Page>
      <Heading title={`Sign in as ${profile.name}`} intro="Enter your Jellyfin password." />
      {where}
      <Field
        label="Password"
        value={password}
        onChangeText={setPassword}
        onSubmitEditing={submit}
        secureTextEntry
        autoComplete="current-password"
        textContentType="password"
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="go"
        maxLength={256}
        autoFocus
      />
      <Message text={message} />
      <Button label={busy ? 'Signing in…' : 'Sign in'} disabled={busy || view.held} onPress={submit} />
      <Button label="Choose another profile" secondary disabled={busy} onPress={() => signin.showPicker()} />
    </Page>
  );
}

function NameStep({ signin, view, busy, where, changeLink, deviceAction, intro, message }: StepProps) {
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const submit = () => {
    if (signin.submitName(name, password) !== false) setPassword('');
  };
  return (
    <Page>
      <Heading
        title="Sign in"
        intro={intro('Enter your Jellyfin name and password.', 'Your sign-in has expired. Enter your name and password to sign in again.')}
      />
      {where}
      <Field
        label="Name"
        value={name}
        onChangeText={setName}
        autoComplete="username"
        textContentType="username"
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        returnKeyType="next"
        maxLength={256}
      />
      <Field
        label="Password"
        value={password}
        onChangeText={setPassword}
        onSubmitEditing={submit}
        secureTextEntry
        autoComplete="current-password"
        textContentType="password"
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="go"
        maxLength={256}
      />
      <Message text={message} />
      <Button label={busy ? 'Signing in…' : 'Sign in'} disabled={busy || view.held} onPress={submit} />
      {deviceAction}
      {view.profiles.length ? <Button label="Choose a profile" secondary disabled={busy} onPress={() => signin.showPicker()} /> : null}
      {changeLink}
    </Page>
  );
}

const styles = StyleSheet.create({
  profiles: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md },
  profile: {
    width: 120,
    minHeight: layout.touchTarget,
    padding: spacing.md,
    gap: spacing.sm,
    alignItems: 'center',
    borderRadius: radii.card,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.surface,
  },
  dimmed: { opacity: 0.6 },
  avatar: {
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.accentTint,
  },
  avatarText: { ...typography.rowHeading, color: colors.text },
  profileName: { ...typography.label, color: colors.text, textAlign: 'center' },
});

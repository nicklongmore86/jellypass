// The PWA's sign-in (app/src/signin.ts), for one household address: its profile picker (the members the gateway lists,
// with a password step for members who have one and a single tap for members marked passwordless), and sign-in by name
// and password for a member the picker does not list (Jellyfin's hidden users), the first screen when it lists nobody.
// Sign-in is always by name (POST /Users/AuthenticateByName), never by a user's ID. Every message is fixed text.
//
// A 429 that says how long to wait (Retry-After) holds the buttons that would try again until then; the app never
// retries by itself.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { HouseholdAddress } from '../api/address';
import { useSession } from '../session/SessionProvider';
import { SignInError, type Profile, type SignInErrorKind } from '../signin/signin-api';
import { HOUSEHOLD_TEXT, initials, SIGNIN_ERROR_TEXT, SIGNIN_NAME_TEXT } from '../signin/wording';
import { Body, Button, Field, Heading, Message, Page } from '../ui';
import { colors, layout, radii, spacing, typography } from '@/theme';

type Step =
  | { kind: 'loading' }
  | { kind: 'failed'; problem: SignInErrorKind }
  | { kind: 'picker' }
  /** The household asks for its password and this phone has not entered it (`again`: it had, or the sign-in expired). */
  | { kind: 'household'; again: boolean }
  | { kind: 'password'; profile: Profile }
  | { kind: 'name' };

function failureOf(error: unknown): SignInError {
  return error instanceof SignInError ? error : new SignInError('unavailable');
}

export function SignInScreen({ address, expired }: { address: HouseholdAddress; expired: boolean }) {
  const session = useSession();
  const { signInApi, completeSignIn, householdDevice: device, changeHousehold, epoch, now } = session;
  const [api] = useState(() => signInApi(address));
  const { origin } = address;
  const [step, setStep] = useState<Step>({ kind: 'loading' });
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [held, setHeld] = useState(() => (device.heldUntil(origin) ?? 0) > now());
  // Whether the household asks for its password (the picker then offers to sign this phone out of it).
  const [householdSignIn, setHouseholdSignIn] = useState(false);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  // The household password has its own state: never Jellyfin's password field, and emptied as it is sent.
  const [householdPassword, setHouseholdPassword] = useState('');
  const view = useSyncExternalStore(device.subscribe, device.snapshot, device.snapshot);
  const working = view.unlocking || view.signingOut;
  const mounted = useRef(true);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(holdTimer.current);
    };
  }, []);

  /** Releases the retrying buttons when the household's hold on this address ends (it outlives this screen). */
  const arm = useCallback(() => {
    clearTimeout(holdTimer.current);
    const left = (device.heldUntil(origin) ?? 0) - now();
    if (left > 0) {
      holdTimer.current = setTimeout(() => {
        if (mounted.current) setHeld(false);
      }, left);
    }
  }, [device, origin, now]);
  useEffect(() => arm(), [arm]);

  /** A 429 that says how long to wait holds the buttons that would try again until then. */
  const hold = useCallback(
    (failure: SignInError) => {
      const seconds = failure.kind === 'rate_limited' ? failure.retryAfterSeconds : undefined;
      if (!seconds) return;
      device.hold(origin, seconds);
      setHeld(true);
      arm();
    },
    [device, origin, arm],
  );

  // What is typed in a step is not carried to the next: every move empties the household password.
  const go = useCallback((next: Step) => {
    setHouseholdPassword('');
    setStep(next);
  }, []);

  /** Looks at the household: the picker, the name step when it lists nobody, the household password step, or the failure. */
  const load = useCallback(
    (signal?: AbortSignal, notice = '') =>
      device.check(address, signal).then(
        (found) => {
          if (signal?.aborted || !mounted.current) return;
          setHouseholdSignIn(found.kind !== 'ordinary');
          if (found.kind === 'password') {
            setHouseholdPassword('');
            setMessage(notice);
            go({ kind: 'household', again: found.again || expired });
            return;
          }
          setMessage('');
          setProfiles(found.profiles);
          go(found.profiles.length ? { kind: 'picker' } : { kind: 'name' });
        },
        (error: unknown) => {
          if (signal?.aborted || !mounted.current) return;
          const failure = failureOf(error);
          hold(failure);
          go({ kind: 'failed', problem: failure.kind });
        },
      ),
    [device, address, expired, hold, go],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  // An unlock that finished while this screen was elsewhere (a setup link opened and cancelled) shows the picker.
  useEffect(() => {
    if (step.kind !== 'household' || working || device.stored()?.address.origin !== origin) return;
    void Promise.resolve().then(() => {
      if (!mounted.current) return;
      go({ kind: 'loading' });
      void load();
    });
  }, [view.version, step.kind, working, device, origin, load, go]);

  /** Signs in; resolves to the failure, or undefined once the app has the sign-in (and has moved on). */
  async function attempt(username: string, secret: string): Promise<SignInError | undefined> {
    setBusy(true);
    setMessage('');
    // Where the app is as the sign-in goes out: if it has moved on by the answer, the sign-in is not kept.
    const sentAt = epoch();
    try {
      const result = await api.signIn(username, secret);
      await completeSignIn(address, result, sentAt);
      return undefined;
    } catch (error) {
      const failure = failureOf(error);
      if (mounted.current) hold(failure);
      // The household no longer has this phone unlocked: ask it again which screen this is.
      if (failure.kind === 'locked' && mounted.current) {
        go({ kind: 'loading' });
        void load();
      }
      return failure;
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  /** Unlocks with the household password. The device object keeps the secret it hands back; the screen then looks again. */
  async function unlock(secret: string) {
    setMessage('');
    try {
      await device.unlock(address, secret);
      // The effect above shows the picker once the secret is kept (a superseded unlock keeps nothing).
    } catch (error) {
      if (!mounted.current) return;
      const failure = failureOf(error);
      hold(failure);
      setMessage(SIGNIN_ERROR_TEXT[failure.kind]);
      // The household says it asks for no password after all: look at its list once more. Ordinary sign-in shows if the
      // marker is gone; otherwise this step stays, with the message.
      if (failure.kind === 'not_set_up') void load(undefined, SIGNIN_ERROR_TEXT.not_set_up);
    }
  }

  /** Signs this phone out of the household; done, the household password step shows, otherwise it says it did not work. */
  async function leaveHousehold() {
    setMessage('');
    const done = await device.signOut(address);
    if (!mounted.current) return;
    if (done) {
      go({ kind: 'loading' });
      void load();
    } else setMessage(HOUSEHOLD_TEXT.signOutFailed);
  }

  const blocked = busy || held || working;
  const deviceAction = householdSignIn ? (
    <Button label={HOUSEHOLD_TEXT.signOutDevice} secondary disabled={busy || working} onPress={() => void leaveHousehold()} />
  ) : null;
  const intro = (signedOut: string, again: string) => (expired ? again : signedOut);
  const changeLink = <Button label="Change household" secondary disabled={busy} onPress={() => void changeHousehold()} />;
  const where = <Body>{address.host}</Body>;

  if (step.kind === 'loading') {
    return (
      <Page>
        <Heading title="Sign in" intro="Loading…" />
        {where}
      </Page>
    );
  }

  if (step.kind === 'failed') {
    return (
      <Page>
        <Heading title="Sign in" />
        {where}
        <Message text={SIGNIN_ERROR_TEXT[step.problem]} />
        <Button
          label="Try again"
          disabled={held}
          onPress={() => {
            go({ kind: 'loading' });
            void load();
          }}
        />
        {changeLink}
      </Page>
    );
  }

  if (step.kind === 'household') {
    const submit = () => {
      // Refused while one is under way: two taps before the button is drawn disabled send one unlock.
      if (held || device.snapshot().unlocking || device.snapshot().signingOut) return;
      // Emptied as it is read: the password is held by nothing but the one call that sends it.
      const secret = householdPassword;
      setHouseholdPassword('');
      if (!secret) {
        setMessage(SIGNIN_ERROR_TEXT.household_password);
        return;
      }
      void unlock(secret);
    };
    return (
      <Page>
        <Heading title={HOUSEHOLD_TEXT.title} intro={step.again ? HOUSEHOLD_TEXT.introAgain : HOUSEHOLD_TEXT.intro} />
        {where}
        <Field
          label={HOUSEHOLD_TEXT.field}
          value={householdPassword}
          onChangeText={setHouseholdPassword}
          onSubmitEditing={submit}
          editable={!working}
          secureTextEntry
          autoComplete="current-password"
          textContentType="password"
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="go"
          autoFocus
        />
        <Message text={message} />
        <Button label={view.unlocking ? HOUSEHOLD_TEXT.submitting : HOUSEHOLD_TEXT.submit} disabled={held || working} onPress={submit} />
        {changeLink}
      </Page>
    );
  }

  if (step.kind === 'picker') {
    const choose = (profile: Profile) => {
      if (profile.hasPassword) {
        setPassword('');
        setMessage('');
        go({ kind: 'password', profile });
        return;
      }
      void attempt(profile.name, '').then((failure) => {
        if (!failure || !mounted.current) return;
        // A member who was passwordless and no longer is gets the password step rather than a dead end.
        if (failure.kind === 'invalid') {
          setPassword('');
          go({ kind: 'password', profile });
        }
        setMessage(SIGNIN_ERROR_TEXT[failure.kind]);
      });
    };
    return (
      <Page>
        <Heading
          title="Sign in"
          intro={intro('Choose your profile to sign in.', 'Your sign-in has expired. Choose your profile to sign in again.')}
        />
        {where}
        <View style={styles.profiles}>
          {profiles.map((profile) => (
            <Pressable
              key={profile.id}
              accessibilityRole="button"
              accessibilityLabel={profile.name}
              accessibilityState={{ disabled: blocked }}
              disabled={blocked}
              onPress={() => choose(profile)}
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
        <Button
          label="Sign in with a different name"
          secondary
          disabled={busy}
          onPress={() => {
            setName('');
            setPassword('');
            setMessage('');
            go({ kind: 'name' });
          }}
        />
        {deviceAction}
        {changeLink}
      </Page>
    );
  }

  if (step.kind === 'password') {
    const { profile } = step;
    const submit = () => {
      if (blocked) return;
      // The field is emptied as it is read, so the password is held by nothing but the one call that sends it.
      const secret = password;
      setPassword('');
      if (!secret) {
        setMessage(SIGNIN_ERROR_TEXT.invalid);
        return;
      }
      void attempt(profile.name, secret).then((failure) => {
        if (failure && mounted.current) setMessage(SIGNIN_ERROR_TEXT[failure.kind]);
      });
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
        <Button label={busy ? 'Signing in…' : 'Sign in'} disabled={blocked} onPress={submit} />
        <Button
          label="Choose another profile"
          secondary
          disabled={busy}
          onPress={() => {
            setPassword('');
            setMessage('');
            go({ kind: 'picker' });
          }}
        />
      </Page>
    );
  }

  const submitName = () => {
    if (blocked) return;
    const username = name.trim();
    const secret = password;
    setPassword('');
    if (!username) {
      setMessage(SIGNIN_NAME_TEXT.missing);
      return;
    }
    void attempt(username, secret).then((failure) => {
      if (failure && mounted.current) setMessage(failure.kind === 'invalid' ? SIGNIN_NAME_TEXT.invalid : SIGNIN_ERROR_TEXT[failure.kind]);
    });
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
        onSubmitEditing={submitName}
        secureTextEntry
        autoComplete="current-password"
        textContentType="password"
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="go"
        maxLength={256}
      />
      <Message text={message} />
      <Button label={busy ? 'Signing in…' : 'Sign in'} disabled={blocked} onPress={submitName} />
      {deviceAction}
      {profiles.length ? (
        <Button
          label="Choose a profile"
          secondary
          disabled={busy}
          onPress={() => {
            setPassword('');
            setMessage('');
            go({ kind: 'picker' });
          }}
        />
      ) : null}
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

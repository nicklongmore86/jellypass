import { SignInError, type Profile, type SignInApi, type SignInErrorKind } from './api.js';
import { householdSignIn, nameForm, passwordForm, profilePicker, SIGNIN_ERROR_TEXT, SIGNIN_NAME_TEXT, signInUnavailable, type SignInReason } from './render.js';
import { signedInUser, storeSignIn } from './session.js';

/** How long the household sign-in status may take before the app stops waiting for it (it never delays the profiles). */
const HOUSEHOLD_STATUS_TIMEOUT_MS = 3_000;

export interface SignInScreenOptions {
  doc: Document;
  api: SignInApi;
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  origin: string;
  /** Replaces the screen; `busy` also marks it as loading. */
  show: (...nodes: Node[]) => void;
  announce: (message: string) => void;
  setTitle: (title: string) => void;
  /** Moves focus to the screen's heading (not on the very first screen, so the page's own focus is kept). */
  focusHeading: () => void;
  /** The sign-in is stored: show the app. */
  signedIn: () => void;
  /** False once the person has gone to another screen. */
  current: () => boolean;
  signal: AbortSignal;
}

/**
 * Jellyfin's own profile picker, inside the app: the household's members (the gateway lists only them on this host), a
 * password step for members who have one and a single tap for members marked passwordless; and sign-in by name and
 * password for a member the picker does not list (Jellyfin's hidden users), the first screen when it lists nobody. The sign-in is the same call
 * Jellyfin web makes, through the same gateway, so its household scoping and rate limits apply, and it is stored where
 * Jellyfin web keeps its own (see session.ts). Every message is fixed text.
 */
export async function showSignIn(options: SignInScreenOptions, expired: boolean): Promise<void> {
  const { doc, api, show, announce, setTitle } = options;
  let profiles: Profile[];
  setTitle('Sign in');
  announce('Loading…');
  try {
    profiles = await api.profiles(options.signal);
  } catch (error) {
    if (!options.current() || options.signal.aborted) return;
    announce('');
    show(signInUnavailable(doc, error instanceof SignInError ? error.kind : 'unavailable', () => void showSignIn(options, expired)));
    options.focusHeading();
    return;
  }
  if (!options.current()) return;
  announce('');
  const held = expired ? userKey(signedInUser(options.storage, options.origin) ?? '') : '';
  const reason: SignInReason = !expired ? 'none' : profiles.length && !profiles.some((profile) => userKey(profile.id) === held) ? 'unlisted' : 'expired';
  let submitting = false;
  let household: { required: boolean; unlocked: boolean } | undefined;
  let pickerRoot: HTMLElement | undefined;

  /** A household that requires household sign-in, and this device is not signed in to it: its page comes first. */
  function showHousehold(): void {
    announce('');
    show(householdSignIn(doc));
    options.focusHeading();
  }

  /** Signs in; resolves to the failure to show, or undefined once the app has been told. */
  async function attempt(username: string, password: string): Promise<SignInErrorKind | undefined> {
    if (submitting) return undefined;
    submitting = true;
    try {
      const result = await api.signIn(username, password);
      if (!options.current()) return undefined;
      const stored = storeSignIn(options.storage, options.origin, { serverId: result.serverId, userId: result.userId, token: result.token });
      if (!stored) return 'storage';
      announce('Signed in.');
      options.signedIn();
      return undefined;
    } catch (error) {
      const kind = error instanceof SignInError ? error.kind : 'unavailable';
      if (kind !== 'household') return kind;
      if (options.current()) showHousehold();
      return undefined;
    } finally {
      submitting = false;
    }
  }

  function showPicker(): void {
    const picker = profilePicker(doc, profiles, {
      reason,
      householdSignedIn: household?.required === true && household.unlocked,
      onName: () => showName(),
      onChoose: (profile, button) => {
        if (profile.hasPassword) return showPassword(profile);
        picker.message.textContent = '';
        for (const other of picker.root.querySelectorAll<HTMLButtonElement>('button.profile')) other.disabled = true;
        announce('Signing in…');
        void attempt(profile.name, '').then((failure) => {
          if (!options.current() || !failure) return;
          announce('');
          // A member who was passwordless and no longer is gets the password step rather than a dead end.
          if (failure === 'invalid') return showPassword(profile, failure);
          for (const other of picker.root.querySelectorAll<HTMLButtonElement>('button.profile')) other.disabled = false;
          picker.message.textContent = SIGNIN_ERROR_TEXT[failure];
          button.focus();
        });
      },
    });
    pickerRoot = picker.root;
    show(picker.root);
    options.focusHeading();
  }

  function showPassword(profile: Profile, failure?: SignInErrorKind): void {
    const step = passwordForm(doc, profile, {
      onBack: showPicker,
      onSubmit: (password) => {
        if (!password) {
          step.message.textContent = SIGNIN_ERROR_TEXT.invalid;
          step.input.setAttribute('aria-invalid', 'true');
          step.input.focus();
          return;
        }
        step.message.textContent = '';
        step.input.removeAttribute('aria-invalid');
        step.submit.disabled = true;
        step.submit.textContent = 'Signing in…';
        announce('Signing in…');
        void attempt(profile.name, password).then((problem) => {
          if (!options.current()) return;
          step.input.value = '';
          if (!problem) return;
          announce('');
          step.submit.disabled = false;
          step.submit.textContent = 'Sign in';
          step.message.textContent = SIGNIN_ERROR_TEXT[problem];
          if (problem === 'invalid') step.input.setAttribute('aria-invalid', 'true');
          step.input.focus();
        });
      },
    });
    if (failure) step.message.textContent = SIGNIN_ERROR_TEXT[failure];
    show(step.root);
    options.focusHeading();
    step.input.focus();
  }

  /** `focusName` is false for the very first screen, so the page's own focus is kept. */
  function showName(focusName = true): void {
    const step = nameForm(doc, {
      reason,
      ...(profiles.length ? { onBack: showPicker } : {}),
      onSubmit: (typed, password) => {
        const username = typed.trim();
        if (!username) {
          step.message.textContent = SIGNIN_NAME_TEXT.missing;
          step.username.setAttribute('aria-invalid', 'true');
          step.username.focus();
          return;
        }
        step.message.textContent = '';
        step.username.removeAttribute('aria-invalid');
        step.input.removeAttribute('aria-invalid');
        step.submit.disabled = true;
        step.submit.textContent = 'Signing in…';
        announce('Signing in…');
        void attempt(username, password).then((problem) => {
          if (!options.current() || !problem) return;
          announce('');
          step.submit.disabled = false;
          step.submit.textContent = 'Sign in';
          step.message.textContent = problem === 'invalid' ? SIGNIN_NAME_TEXT.invalid : SIGNIN_ERROR_TEXT[problem];
          if (problem === 'invalid') {
            step.username.setAttribute('aria-invalid', 'true');
            step.input.setAttribute('aria-invalid', 'true');
          }
          step.input.focus();
        });
      },
    });
    show(step.root);
    options.focusHeading();
    if (focusName) step.username.focus();
  }

  if (profiles.length) showPicker();
  else showName(false);
  // Only where the profile list said the household requires household sign-in (a switch-off household makes no other
  // call): whether this device is signed in to it, asked after the profiles are shown and given a few seconds at most.
  // A device not signed in to it lists no one, so the household's sign-in page replaces the screen.
  if (!api.householdStatus || !api.householdRequired?.()) return;
  const asking = new AbortController();
  const timer = setTimeout(() => asking.abort(), HOUSEHOLD_STATUS_TIMEOUT_MS);
  const stop = () => asking.abort();
  options.signal.addEventListener('abort', stop, { once: true });
  household = await api.householdStatus(asking.signal).catch(() => undefined);
  clearTimeout(timer);
  options.signal.removeEventListener('abort', stop);
  if (!household?.required || !options.current() || options.signal.aborted || submitting) return;
  if (!household.unlocked) showHousehold();
  // Still on the picker: shown again with its link that signs the device out of the household.
  else if (pickerRoot?.isConnected) showPicker();
}

/** A user ID as Jellyfin compares them: with or without hyphens, in any letter case. */
function userKey(id: string): string {
  return id.replace(/-/g, '').toLowerCase();
}

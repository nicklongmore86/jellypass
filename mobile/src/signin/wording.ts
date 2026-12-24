// The sign-in screens' fixed text. Failures use the PWA's wording (app/src/render.ts, SIGNIN_ERROR_TEXT and
// SIGNIN_NAME_TEXT): none of it says whether a name exists, and no answer's body, status or upstream message is shown.

import type { AddressProblem } from '../api/address';
import type { SignInErrorKind } from './signin-api';

export const SIGNIN_ERROR_TEXT: Record<SignInErrorKind, string> = {
  invalid: "That didn't work. Check your password and try again.",
  rate_limited: 'Too many attempts. Wait a few minutes, then try again.',
  unavailable: "Can't sign in right now. Try again in a moment.",
  offline: 'Check your connection, then try again.',
  // The app's own: the PWA is always on its household's address, so never meets these two.
  not_found: "There's no JellyPass household at this address. Check it, then try again.",
  storage: "Can't keep your sign-in on this device. Try again in a moment.",
  // Household password (the household asks for one before its profiles):
  household_password: "That isn't the household password. Check it and try again.",
  busy: "The household couldn't finish that. Try again in a moment.",
  changed: 'The household changed while you were unlocking. Try again.',
  not_set_up: "The household password isn't set up yet. Ask whoever runs your household's server.",
  locked: 'This phone needs the household password.',
};

/** The household password step's fixed text. */
export const HOUSEHOLD_TEXT = {
  title: 'Household password',
  intro: 'This phone needs the household password. Enter it once, then choose your profile.',
  introAgain: 'This phone needs the household password again. Enter it, then choose your profile.',
  field: 'Household password',
  submit: 'Unlock',
  submitting: 'Unlocking…',
  signOutDevice: 'Sign this phone out of the household',
  signOutFailed: "Couldn't sign this phone out. Try again.",
} as const;

/** The name form's own fixed text: its refusal cannot say whether the name or the password was wrong. */
export const SIGNIN_NAME_TEXT = {
  missing: 'Enter your name.',
  invalid: "That didn't work. Check your name and password and try again.",
} as const;

export const ADDRESS_TEXT = {
  /** The address screen's help, under its heading. No address is ever suggested but the neutral example. */
  intro: "Enter the address your household's administrator gave you, for example https://media.example.com, or open the setup link they sent you.",
  /** What the app is, for a reviewer or anyone who installed it without a household. */
  about: 'JellyPass is a companion app for a JellyPass household server. You get the address from whoever runs your Jellyfin.',
  learnMore: 'What is JellyPass?',
  badLink: "That link doesn't have a JellyPass household address in it.",
} as const;

/** Why a signed-in app could not check its sign-in at start (the sign-in is kept). */
export const STALLED_TEXT = {
  app_access_disabled: 'App access is off for this household. Contact your administrator for help.',
  offline: 'Check your connection, then try again.',
  rate_limited: 'Too many requests. Wait a few minutes, then try again.',
  not_found: "There's no JellyPass household at this address any more.",
  unavailable: "Can't reach your household right now. Try again in a moment.",
} as const;

/** Why a typed address was refused (readHouseholdAddress's AddressProblem). */
export const ADDRESS_PROBLEM_TEXT: Record<AddressProblem, string> = {
  invalid:
    "That isn't a household address. Enter the address your household's administrator gave you, for example https://media.example.com.",
  http: 'JellyPass only connects over HTTPS. Enter the https:// address your household\'s administrator gave you.',
  local:
    "JellyPass can't connect to an IP address or a .local name. Enter the address your household's administrator gave you, for example https://media.example.com.",
  unicode:
    "JellyPass can't use this address as typed. Ask your household's administrator for its plain form, which starts with xn--.",
  extra: 'Enter only the address, with nothing before or after it, for example https://media.example.com.',
};

export type StalledKind = keyof typeof STALLED_TEXT;

/** Up to two letters for a profile's avatar: the first letter of the first two words. */
export function initials(name: string): string {
  const letters = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => Array.from(word)[0] ?? '')
    .join('')
    .toUpperCase();
  return letters || '?';
}

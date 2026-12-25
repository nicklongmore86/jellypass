// The sign-in controller on its own, with a fake sign-in API: what cannot be reached through the screens (a check
// cancelled by the provider going, a sign-in API that cannot even be made).
import { createSignInController, type SignInControllerOptions } from '../src/session/signin-controller';
import type { SignInApi } from '../src/signin/signin-api';
import { ADDRESS, store } from './support/household';

/** A promise held until `release()`. */
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

async function flush() {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function fakeApi(over: Partial<SignInApi> = {}): SignInApi & { calls: string[] } {
  const calls: string[] = [];
  const api = {
    calls,
    profiles: async () => [],
    directory: async () => {
      calls.push('directory');
      return { profiles: [], householdSignIn: true };
    },
    status: async () => {
      calls.push('status');
      return { required: true, unlocked: false };
    },
    unlock: async () => {
      calls.push('unlock');
      return `jpd_${'A'.repeat(43)}`;
    },
    signOutDevice: async () => true,
    signIn: async () => ({ token: 't', userId: 'u', name: 'n' }),
    signOut: async () => undefined,
    ...over,
  };
  return api;
}

function controllerWith(createApi: SignInControllerOptions['createApi']) {
  const controller = createSignInController();
  controller.configure({ createApi, epoch: () => 0, complete: async () => undefined } satisfies SignInControllerOptions);
  return controller;
}

beforeEach(() => {
  store.__items.clear();
});

describe('the sign-in controller', () => {
  it('a check cancelled by the provider going asks nothing more and writes nothing (no marker, no step)', async () => {
    const listGate = gate();
    const api = fakeApi({
      directory: async () => {
        api.calls.push('directory');
        await listGate.promise;
        return { profiles: [{ id: 'u-ana', name: 'Ana Lima', hasPassword: false }], householdSignIn: true };
      },
    });
    const controller = controllerWith(() => api);
    const entered = controller.enter(ADDRESS);
    await flush();
    expect(api.calls).toEqual(['directory']);
    controller.dispose();
    listGate.release();
    await entered;
    expect(api.calls).toEqual(['directory']);
    expect(controller.getSnapshot()).toMatchObject({ marked: false, step: { kind: 'loading' }, profiles: [] });
  });

  it('an unlock whose sign-in API cannot be made gives the operation back and says so', async () => {
    let made = 0;
    const api = fakeApi();
    const controller = controllerWith(() => {
      made += 1;
      // The check's API is made; the unlock's is not.
      if (made > 1) throw new Error('no API');
      return api;
    });
    await controller.enter(ADDRESS);
    expect(controller.getSnapshot().step).toEqual({ kind: 'household', again: false });
    await controller.unlock('synthetic-household-password');
    expect(controller.getSnapshot()).toMatchObject({ operation: undefined, notice: 'unavailable', step: { kind: 'household' } });
    expect(controller.busy()).toBe(false);
    expect(api.calls).toEqual(['directory', 'status']);
  });
});

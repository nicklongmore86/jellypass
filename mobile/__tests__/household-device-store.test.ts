// The household device secret's credential item: its own key, this-device-only access, bound to one exact origin, a
// malformed item dropped, and a compare-and-delete that never erases a newer unlock's secret.
import * as SecureStore from 'expo-secure-store';

import { clearDeviceSecretIf, readDeviceSecret, writeDeviceSecret, DEVICE_SECRET_KEY, SESSION_KEY } from '../src/session/store';
import { ADDRESS, OTHER_ORIGIN, store } from './support/household';
import { parseHouseholdAddress } from '../src/api/address';

const THIS_DEVICE = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const FIRST = `jpd_${'A'.repeat(43)}`;
const SECOND = `jpd_${'B'.repeat(43)}`;

beforeEach(() => {
  store.__items.clear();
  jest.clearAllMocks();
});

describe('the device secret', () => {
  it('is written in its own item with this-device-only access, holding the origin and the secret only', async () => {
    await writeDeviceSecret({ address: ADDRESS, secret: FIRST });
    const item = store.__items.get(DEVICE_SECRET_KEY)!;
    expect(item.options).toEqual(THIS_DEVICE);
    expect(JSON.parse(item.value)).toEqual({ address: ADDRESS.origin, secret: FIRST });
    expect(store.__items.has(SESSION_KEY)).toBe(false);
    expect(await readDeviceSecret()).toEqual({ address: ADDRESS, secret: FIRST });
  });

  it.each([
    ['not JSON', 'nope'],
    ['not an object', '"x"'],
    ['no secret', JSON.stringify({ address: ADDRESS.origin })],
    ['a secret of the wrong shape', JSON.stringify({ address: ADDRESS.origin, secret: 'jpd_short' })],
    ['an address that is not an exact origin', JSON.stringify({ address: `${ADDRESS.origin}/web`, secret: FIRST })],
  ])('drops an item with %s', async (_name, value) => {
    store.__items.set(DEVICE_SECRET_KEY, { value, options: undefined });
    expect(await readDeviceSecret()).toBeUndefined();
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
  });

  it('is deleted by compare-and-delete only when it is the one named', async () => {
    const other = parseHouseholdAddress(OTHER_ORIGIN)!;
    await writeDeviceSecret({ address: ADDRESS, secret: SECOND });
    await clearDeviceSecretIf({ address: ADDRESS, secret: FIRST });
    await clearDeviceSecretIf({ address: other, secret: SECOND });
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(true);
    await clearDeviceSecretIf({ address: ADDRESS, secret: SECOND });
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(false);
  });

  it('never throws from a delete, and deletes nothing it cannot read (it is not gone)', async () => {
    await writeDeviceSecret({ address: ADDRESS, secret: FIRST });
    store.getItemAsync.mockRejectedValueOnce(new Error('locked'));
    await expect(clearDeviceSecretIf({ address: ADDRESS, secret: FIRST })).resolves.toBe(false);
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(true);
  });

  it('says whether it is gone: yes when deleted or when it was never there, no when the delete failed', async () => {
    await writeDeviceSecret({ address: ADDRESS, secret: FIRST });
    store.deleteItemAsync.mockRejectedValueOnce(new Error('keychain locked'));
    await expect(clearDeviceSecretIf({ address: ADDRESS, secret: FIRST })).resolves.toBe(false);
    expect(store.__items.has(DEVICE_SECRET_KEY)).toBe(true);
    await expect(clearDeviceSecretIf({ address: ADDRESS, secret: FIRST })).resolves.toBe(true);
    await expect(clearDeviceSecretIf({ address: ADDRESS, secret: FIRST })).resolves.toBe(true);
  });

  it('never lets a delete interleave with a newer write, whichever starts first and however slow the reads are', async () => {
    const slowRead = () => {
      const read = store.getItemAsync.getMockImplementation()!;
      store.getItemAsync.mockImplementation(async (key: string, options?: unknown) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return read(key, options);
      });
      return read;
    };
    for (const deleteFirst of [true, false]) {
      store.__items.clear();
      await writeDeviceSecret({ address: ADDRESS, secret: FIRST });
      const read = slowRead();
      const remove = () => clearDeviceSecretIf({ address: ADDRESS, secret: FIRST });
      const write = () => writeDeviceSecret({ address: ADDRESS, secret: SECOND });
      // Started together, not one after the other: the queue alone orders them.
      await Promise.all(deleteFirst ? [remove(), write()] : [write(), remove()]);
      store.getItemAsync.mockImplementation(read);
      expect([deleteFirst, (await readDeviceSecret())?.secret]).toEqual([deleteFirst, SECOND]);
    }
  });
});

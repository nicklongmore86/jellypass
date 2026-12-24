// Schema 10 (household sign-in) and the stores before it. A release before 4.8 refuses a v10 state file without changing
// it; its rollback is the v9 backup the upgrade kept (see docs/household-access.md). These tests still check that such a
// store carries what it does not know through its own saves of a v9 file: the same state as this build's, as v9.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';

/** Checks that `OlderStore` refuses `file` (v10) untouched, then rewrites it as the v9 file it would have been. */
export async function asV9For(OlderStore, file) {
  const text = await readFile(file, 'utf8');
  const state = JSON.parse(text);
  assert.equal(state.version, 10);
  await assert.rejects(new OlderStore(file).load(), /unsupported state schema version/);
  assert.equal(await readFile(file, 'utf8'), text, 'the older store left the v10 file alone');
  assert.equal(state.householdLogins, undefined, 'no household sign-in state to drop');
  assert.equal(state.householdLoginRevocations, undefined);
  await writeFile(file, JSON.stringify({ ...state, version: 9 }));
}

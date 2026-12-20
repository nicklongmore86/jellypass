import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, mkdir, symlink, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { jobs, resolveTarget, runJobs, withCheckout, withLock } from '../scripts/local-ci.mjs';

const sha = 'a'.repeat(40);
const jobCount = Object.keys(jobs).length;
const signal = new AbortController().signal;

async function run(overrides = {}) {
  const statuses = [];
  const result = await runJobs({
    sha, signal, post: true,
    head: async () => sha,
    execute: async () => {},
    report: async (...status) => statuses.push(status),
    ...overrides,
  });
  return { ...result, statuses };
}

test('maps every job to pending and success', async () => {
  const { statuses } = await run();
  const names = Object.keys(jobs);
  assert.deepEqual(statuses.map(([name, state]) => [name, state]), [
    ...names.map((name) => [name, 'pending']),
    ...names.map((name) => [name, 'success']),
  ]);
});

test('marks a failed job and runs the remaining jobs', async () => {
  const { results } = await run({
    execute: async (name) => { if (name === 'test') throw new Error('failed'); },
  });
  assert.deepEqual(results, {
    test: 'failure', 'jellyfin-integration': 'success', 'seerr-integration': 'success', 'mobile-check': 'success',
  });
});

test('an expired job cannot succeed', async () => {
  const { statuses } = await run({ timeout: 0 });
  assert.ok(statuses.slice(jobCount).every((status) => status[1] === 'failure' && status[2] === 'Timed out'));
});

test('rejects a checkout SHA mismatch before executing any step', async () => {
  const { statuses } = await run({
    head: async () => 'b'.repeat(40),
    execute: async () => assert.fail('Executed a mismatched checkout'),
  });
  assert.ok(statuses.slice(jobCount).every((status) => status[2] === 'Checkout SHA mismatch'));
});

test('refuses fork PRs before fetching', async () => {
  const seen = [];
  await assert.rejects(resolveTarget('2', 'owner/repo', async (args) => {
    seen.push(args);
    return JSON.stringify({ head: { sha, repo: { full_name: 'fork/repo' } } });
  }), /from a fork/);
  assert.deepEqual(seen, [['gh', 'api', 'repos/owner/repo/pulls/2']]);
});

test('no status is posted without --post', async () => {
  assert.deepEqual((await run({ post: false })).statuses, []);
});

test('active lock excludes another run and is released after failure', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'local-ci-lock-test-'));
  t.after(() => rm(dir, { recursive: true }));
  const lock = join(dir, 'lock');
  await assert.rejects(withLock(lock, async () => {
    await assert.rejects(withLock(lock, () => assert.fail()), /locked at/);
    throw new Error('job failed');
  }), /job failed/);
  await withLock(lock, async () => {});
  assert.deepEqual(await readdir(dir), []);
});

test('checkout cleanup removes only the owned registration after work fails', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'local-ci-checkout-test-'));
  t.after(() => rm(dir, { recursive: true }));
  const commands = [];
  let checkout;
  await assert.rejects(withCheckout(dir, sha, async (args) => {
    commands.push(args);
    if (args.includes('add')) checkout = args.at(-2);
    if (args.includes('list')) return `worktree /other\0\0worktree ${checkout}\0\0`;
    return '';
  }, async () => { throw new Error('job failed'); }), /job failed/);
  assert.deepEqual(commands.at(-1), ['git', 'worktree', 'remove', checkout]);
  assert.deepEqual(await readdir(dir), []);
});

async function scratchRun(t, fakePnpm, post = false) {
  const dir = await mkdtemp(join(tmpdir(), 'local-ci-real-test-'));
  t.after(() => rm(dir, { recursive: true }));
  const repo = join(dir, 'repo');
  const bin = join(dir, 'bin');
  await mkdir(repo);
  await mkdir(bin);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  await writeFile(join(repo, 'tracked'), 'initial');
  git('add', 'tracked');
  git('-c', 'user.name=Local CI Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  const sha = git('rev-parse', 'HEAD');
  git('remote', 'add', 'origin', 'https://github.com/example/test.git');
  await writeFile(join(bin, 'gh'), `#!/bin/sh
printf '%s\\n' "$*" >> '${dir}/statuses'
`, { mode: 0o700 });
  await writeFile(join(bin, 'pnpm'), `#!/bin/sh
if [ "$1" = store ]; then printf '%s\\n' '${dir}'; exit; fi
${fakePnpm}
`, { mode: 0o700 });
  // Remembers the one container or image a job creates, so nothing here reaches the real Docker.
  await writeFile(join(bin, 'docker'), `#!/bin/sh
printf '%s\\n' "$*" >> '${dir}/docker'
case "$1" in
  run) touch '${dir}/container' ;;
  build) touch '${dir}/image' ;;
  ps) [ ! -e '${dir}/container' ] || echo c1 ;;
  images) [ ! -e '${dir}/image' ] || echo i1 ;;
  rm) rm '${dir}/container' ;;
  image) rm '${dir}/image' ;;
esac
`, { mode: 0o700 });
  const entry = new URL('../scripts/local-ci.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `import { main } from ${JSON.stringify(entry)}; await main(${JSON.stringify(post ? [sha, '--post'] : [sha])}, ${JSON.stringify(bin)});`],
  { cwd: repo, env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, TMPDIR: dir } });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  return { child, done: once(child, 'close'), output: () => output, dir, git,
    lock: join(repo, '.git', 'local-ci.lock') };
}

for (const interruption of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  test(`${interruption} kills the job group and removes the real worktree and lock`, { timeout: 15_000 }, async (t) => {
    const run = await scratchRun(t, 'exec sleep 60', true);
    let owner;
    for (let attempt = 0; attempt < 200; attempt++) {
      try {
        owner = JSON.parse(await readFile(join(run.lock, 'owner.json'), 'utf8'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (owner?.jobGroup) break;
      await delay(25);
    }
    assert.ok(owner?.jobGroup, run.output());
    assert.equal(owner.pid, run.child.pid);
    assert.equal(owner.post, true);
    run.child.kill(interruption);
    assert.deepEqual(await run.done, [1, null], run.output());
    const statuses = (await readFile(join(run.dir, 'statuses'), 'utf8')).trim().split('\n');
    assert.equal(statuses.length, jobCount * 2);
    assert.ok(statuses.slice(0, jobCount).every((line) => line.includes('state=pending')));
    assert.ok(statuses.slice(jobCount).every((line) => line.includes('state=failure')));
    assert.throws(() => process.kill(-owner.jobGroup, 0), { code: 'ESRCH' });
    assert.ok(!run.git('worktree', 'list', '--porcelain').includes(owner.temp));
    await assert.rejects(readdir(owner.temp), { code: 'ENOENT' });
    await assert.rejects(readdir(run.lock), { code: 'ENOENT' });
  });
}

test('refusal includes the lock path, recorded owner and recovery steps', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'local-ci-refusal-'));
  t.after(() => rm(dir, { recursive: true }));
  const lock = join(dir, 'local-ci.lock');
  await mkdir(lock);
  await assert.rejects(withLock(lock, () => assert.fail()), /missing or unreadable/);
  await writeFile(join(lock, 'owner.json'), '{"pid":123}');
  await assert.rejects(withLock(lock, () => assert.fail()), (error) => {
    assert.ok(error.message.includes(lock));
    assert.ok(error.message.includes('"pid":123'));
    assert.match(error.message, /Confirm the owner is dead/);
    assert.match(error.message, /git worktree remove/);
    return true;
  });
});

test('a real checkout with tracked changes cannot pass', { timeout: 15_000 }, async (t) => {
  const run = await scratchRun(t, 'printf changed > tracked');
  assert.deepEqual(await run.done, [1, null], run.output());
  assert.match(run.output(), /test: failure \(Job left tracked changes/);
});

test('Docker steps get a free port, and what they leave behind is removed', { timeout: 15_000 }, async (t) => {
  const run = await scratchRun(t, `case "$1" in
  test:real|test:seerr) docker run image; echo "$1 $JELLYFIN_PORT $SEERR_PORT" >> "$(dirname "$TMPDIR")/ports" ;;
esac
[ "$*" != '-C mobile test' ] || [ "$NODE_OPTIONS" = --max-old-space-size=3072 ]`);
  assert.deepEqual(await run.done, [0, null], run.output());
  for (const name of Object.keys(jobs)) assert.match(run.output(), new RegExp(`^${name}: success`, 'm'));
  const calls = (await readFile(join(run.dir, 'docker'), 'utf8')).trim().split('\n');
  const id = /--tag jellypass-local-ci:(jellypass-ci-\w+)/.exec(calls[0])?.[1];
  assert.ok(id, calls[0]);
  const ps = `ps --all --quiet --filter label=jellypass-local-ci=${id}`;
  const images = `images --quiet jellypass-local-ci:${id}`;
  const container = [`run --label jellypass-local-ci=${id} image`, ps, 'rm --force --volumes c1', images];
  assert.deepEqual(calls, [
    `build --tag jellypass-local-ci:${id} .`, ps, images, `image rm jellypass-local-ci:${id}`,
    ...container, ...container,
  ]);
  assert.match(await readFile(join(run.dir, 'ports'), 'utf8'), /^test:real (\d+) \1\ntest:seerr (\d+) \2\n$/);
});

test('an interrupted container job leaves no container behind', { timeout: 15_000 }, async (t) => {
  const run = await scratchRun(t, '[ "$1" != test:real ] || { docker run image; exec sleep 60; }');
  for (let attempt = 0; attempt < 400; attempt++) {
    if ((await readdir(run.dir)).includes('container')) break;
    await delay(25);
  }
  run.child.kill('SIGTERM');
  assert.deepEqual(await run.done, [1, null], run.output());
  assert.match(run.output(), /^jellyfin-integration: failure \(Interrupted\)/m);
  assert.ok((await readFile(join(run.dir, 'docker'), 'utf8')).includes('rm --force --volumes c1'));
  assert.ok(!(await readdir(run.dir)).includes('container'));
});

test('the CLI rejects an invalid target when invoked through a symlink', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'local-ci-symlink-test-'));
  t.after(() => rm(dir, { recursive: true }));
  const entry = join(dir, 'local-ci.mjs');
  await symlink(new URL('../scripts/local-ci.mjs', import.meta.url), entry);
  const child = spawn(process.execPath, [entry, 'not-a-target'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let error = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { error += chunk; });
  assert.deepEqual(await once(child, 'close'), [1, null]);
  assert.match(error, /Usage:/);
});

// What the workflows and image builds run from outside the repository: pinned, so a moved tag can't change it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (path) => readFileSync(join(root, path), 'utf8');
const WORKFLOWS = readdirSync(join(root, '.github/workflows')).map((name) => `.github/workflows/${name}`);
const DOCKERFILES = ['Dockerfile', 'examples/proxy/caddy/Dockerfile'];

test('every action in every workflow is pinned to a full commit SHA, with its version in a comment', () => {
  let uses = 0;
  for (const path of WORKFLOWS) {
    read(path).split('\n').forEach((line, index) => {
      if (!/^\s*(?:-\s+)?uses:/.test(line)) return;
      uses += 1;
      assert.match(line, /uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${path}:${index + 1}`);
    });
  }
  assert.ok(uses > 0);
});

test('one version of an action has one SHA in every workflow', () => {
  const pins = new Map();
  for (const path of WORKFLOWS) {
    for (const [, action, sha, version] of read(path).matchAll(/uses: (\S+)@(\S+) # (\S+)/g)) {
      const key = `${action} ${version}`;
      assert.equal(sha, pins.get(key) ?? sha, `${path}: ${key}`);
      pins.set(key, sha);
    }
  }
});

test('every image a Dockerfile builds from has a readable tag and a digest, the same for the same tag', () => {
  for (const path of DOCKERFILES) {
    const digests = new Map();
    const images = [...read(path).matchAll(/^FROM (\S+)/gm)].map((match) => match[1]);
    assert.ok(images.length > 0, path);
    for (const image of images) {
      assert.match(image, /^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/, path);
      const [tag, digest] = image.split('@');
      assert.equal(digest, digests.get(tag) ?? digest, `${path}: ${tag}`);
      digests.set(tag, digest);
    }
  }
});

test('Dependabot keeps the action and image pins current', () => {
  const config = read('.github/dependabot.yml');
  for (const ecosystem of ['github-actions', 'docker']) assert.match(config, new RegExp(`package-ecosystem: ${ecosystem}$`, 'm'));
  for (const path of DOCKERFILES) assert.match(config, new RegExp(`^ +- /${path.replace(/\/?Dockerfile$/, '')}$`, 'm'), path);
});

test('no workflow runs a script it downloads', () => {
  for (const path of WORKFLOWS) assert.doesNotMatch(read(path), /\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/, path);
});

// The step as GitHub runs it (bash -eo pipefail), with a curl that writes a file of our own.
test('the screenshot job unpacks Maestro only if its checksum is the pinned one', (t) => {
  const workflow = read('.github/workflows/mobile-screenshots.yaml');
  assert.match(workflow, /^ {6}MAESTRO_VERSION: \d+\.\d+\.\d+\n {6}MAESTRO_SHA256: [0-9a-f]{64}$/m);
  const script = /- name: Install Maestro\n(?: {8}.*\n)*? {8}run: \|\n((?: {10}.*\n)*)/.exec(workflow)?.[1].replace(/^ {10}/gm, '');
  assert.ok(script);
  const temp = mkdtempSync(join(tmpdir(), 'maestro-step-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const stubs = {
    curl: 'while [ "$1" != -o ]; do shift; done; printf downloaded > "$2"',
    unzip: 'echo unpacked >> "$RUNNER_TEMP/log"',
    shasum: 'exec sha256sum -c -',
  };
  for (const [name, body] of Object.entries(stubs)) writeFileSync(join(temp, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const run = (sha256) => spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
    encoding: 'utf8',
    env: { PATH: `${temp}:${process.env.PATH}`, RUNNER_TEMP: temp, GITHUB_PATH: join(temp, 'path'), MAESTRO_VERSION: '0.0.0', MAESTRO_SHA256: sha256 },
  });
  assert.notEqual(run('0'.repeat(64)).status, 0);
  assert.equal(existsSync(join(temp, 'log')), false, 'a wrong file is never unpacked');
  assert.equal(existsSync(join(temp, 'path')), false);
  const good = run(createHash('sha256').update('downloaded').digest('hex'));
  assert.equal(good.status, 0, good.stderr);
  assert.equal(readFileSync(join(temp, 'path'), 'utf8'), `${temp}/maestro/bin\n`);
});

test('the Caddy example builds a pinned release of its plugin', () => {
  const modules = [...read('examples/proxy/caddy/Dockerfile').matchAll(/--with (\S+)/g)].map((match) => match[1]);
  assert.ok(modules.length > 0);
  for (const module of modules) assert.match(module, /@v\d+\.\d+\.\d+$/);
});

test('EAS CLI is locked with everything it depends on, each package from npm by checksum', () => {
  const pinned = JSON.parse(read('.github/eas-cli/package.json')).dependencies['eas-cli'];
  const { '': project, ...locked } = JSON.parse(read('.github/eas-cli/package-lock.json')).packages;
  assert.deepEqual(project.dependencies, { 'eas-cli': pinned });
  assert.equal(locked['node_modules/eas-cli'].version, pinned);
  for (const [path, entry] of Object.entries(locked)) {
    assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\//, path);
    assert.match(entry.integrity, /^sha512-/, path);
  }
});

const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });

test('Git ignores the settings made from every example file, and none of the examples', () => {
  const made = ['.env', '.env.production', 'examples/proxy/cloudflare-tunnel/credentials.json',
    ...['caddy', 'cloudflare-tunnel', 'traefik'].flatMap((name) => ['.env', 'jellypass.env', 'data/grants.json'].map((file) => `examples/proxy/${name}/${file}`))];
  for (const path of made) assert.equal(git('check-ignore', '--no-index', '-q', path).status, 0, `${path} is not ignored`);
  // --no-index: as if they were not tracked yet, so an ignored example would be noticed.
  for (const path of ['.env.example', ...['caddy', 'cloudflare-tunnel', 'traefik'].map((name) => `examples/proxy/${name}/env.example`)]) {
    assert.equal(git('check-ignore', '--no-index', '-q', path).status, 1, `${path} is ignored`);
  }
  assert.equal(git('ls-files', '--cached', '--ignored', '--exclude-standard').stdout, '', 'a tracked file is ignored');
});

test('the secret scan runs on every pull request and push to main, with read-only access and no secret', () => {
  const workflow = read('.github/workflows/secret-scan.yaml');
  assert.match(workflow, /^on:\n {2}push:\n {4}branches: \[main\]\n {2}pull_request:\n\npermissions:\n {2}contents: read\n\n/m);
  assert.equal(workflow.match(/permissions:/g).length, 1);
  assert.doesNotMatch(workflow, /secrets\.|github\.token|continue-on-error|\bif:/);
  assert.match(workflow, /run: bash scripts\/secret-scan\.sh "\$BASE"$/m);
});

// Gitleaks itself is not downloaded here: the script runs with a curl that writes a file of our own.
test('the secret scan never runs a Gitleaks whose checksum is not the pinned one', (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'secret-scan-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  writeFileSync(join(temp, 'curl'), '#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done; printf downloaded > "$2"\n', { mode: 0o755 });
  writeFileSync(join(temp, 'tar'), `#!/bin/sh\necho unpacked > "${temp}/log"\n`, { mode: 0o755 });
  const { status } = spawnSync('bash', ['scripts/secret-scan.sh'], { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${temp}:${process.env.PATH}` } });
  assert.notEqual(status, 0);
  assert.equal(existsSync(join(temp, 'log')), false);
});

// The scan itself, in a repository of its own whose origin gives any commit by its SHA, as GitHub does. In place of
// Gitleaks, a stand-in finds the word PLANTED in the lines the same `git log` adds, or in the files: what is tested is
// which commits the script has it read, and what the script makes of its answers.
const STAND_IN = `#!/usr/bin/env bash
[ -z "$SCANNER_FAILS" ] || { echo 'ERR fatal: made up' >&2; exit "$SCANNER_FAILS"; }
mode="$1"
for arg; do case "$arg" in --log-opts=*) opts="\${arg#--log-opts=}" ;; esac; [ "$last" != --report-path ] || report="$arg"; last="$arg"; done
if [ "$mode" = git ]; then found="$(git log -p -U0 $opts | grep -c '^+.*PLANTED')"; else found="$(grep -r --exclude=.gitleaks.toml -c PLANTED . | grep -vc ':0$')"; fi
[ "$found" != 0 ] || { echo '[]' > "$report"; exit 0; }
echo '[{"RuleID":"made-up","File":"notes.txt","StartLine":1,"Commit":"0123456789abcdef","Secret":"PLANTED"}]' > "$report"
exit 10
`;
const NO_COMMIT = '0'.repeat(40);

describe('the secret scan\'s reading of what was pushed', () => {
  /** A clone with one commit already accepted, `commit(text)` to add one, and `scan(base)` to run the script. */
  function pushed(t, { accepted = 'plain' } = {}) {
    const temp = mkdtempSync(join(tmpdir(), 'secret-scan-'));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const [origin, clone, bin] = ['origin', 'clone', 'bin'].map((name) => join(temp, name));
    const identity = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.test', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.test' };
    const env = { ...process.env, ...identity, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', PATH: `${bin}:${process.env.PATH}`, SCANNER_FAILS: '' };
    const run = (cwd, command, ...args) => {
      const { status, stdout, stderr } = spawnSync(command, args, { cwd, env, encoding: 'utf8' });
      assert.equal(status, 0, `${command} ${args.join(' ')}: ${stderr}`);
      return stdout.trim();
    };
    mkdirSync(bin);
    writeFileSync(join(temp, 'gitleaks'), STAND_IN, { mode: 0o755 });
    run(temp, 'tar', '-czf', 'gitleaks.tar.gz', 'gitleaks');
    writeFileSync(join(bin, 'curl'), `#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done; cp "${temp}/gitleaks.tar.gz" "$2"\n`, { mode: 0o755 });
    // Read the checksum line so the producer cannot get SIGPIPE under pipefail.
    for (const name of ['sha256sum', 'shasum']) {
      writeFileSync(join(bin, name), '#!/bin/sh\ncat > /dev/null\n', { mode: 0o755 });
    }
    run(temp, 'git', 'init', '-q', '-b', 'main', origin);
    run(origin, 'git', 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    run(origin, 'git', 'config', 'receive.denyCurrentBranch', 'ignore');
    run(temp, 'git', 'clone', '-q', `file://${origin}`, clone);
    run(clone, 'git', 'checkout', '-q', '-B', 'main');
    mkdirSync(join(clone, 'scripts'));
    for (const file of ['scripts/secret-scan.sh', '.gitleaks.toml']) writeFileSync(join(clone, file), read(file));
    const git = (...args) => run(clone, 'git', ...args);
    const commit = (text, file = 'notes.txt') => {
      writeFileSync(join(clone, file), `${text}\n`);
      git('add', '-A');
      git('commit', '-q', '-m', 'a change');
      return git('rev-parse', 'HEAD');
    };
    commit(accepted);
    const base = commit('accepted');
    git('push', '-q', 'origin', 'main');
    return {
      temp, origin, base, git, commit,
      onNoBranch: () => run(origin, 'git', 'commit-tree', `${base}^{tree}`, '-p', base, '-m', 'replaced'),
      scan: (args = [base], { cwd = clone, fails = '' } = {}) => {
        const { status, stdout, stderr } = spawnSync('bash', ['scripts/secret-scan.sh', ...args], { cwd, env: { ...env, SCANNER_FAILS: fails }, encoding: 'utf8' });
        assert.doesNotMatch(stdout + stderr, /PLANTED/, 'what was found is never printed');
        return { status, output: stdout + stderr };
      },
    };
  }

  test('finds a secret added and removed again since the base, and leaves accepted history alone', (t) => {
    const repo = pushed(t, { accepted: 'PLANTED long ago' });
    repo.commit('a clean change');
    assert.equal(repo.scan().status, 0);
    repo.commit('PLANTED');
    repo.commit('removed');
    const { status, output } = repo.scan();
    assert.equal(status, 1);
    assert.match(output, /made-up\tnotes\.txt\t1\t0123456789ab/, 'the rule and the place are');
  });

  test('reads all of the history on a first push, which names no base', (t) => {
    const repo = pushed(t);
    assert.equal(repo.scan([NO_COMMIT]).status, 0);
    repo.commit('PLANTED');
    repo.commit('removed');
    for (const base of [NO_COMMIT, '']) assert.equal(repo.scan([base]).status, 1, `base "${base}"`);
  });

  test('fetches the base a force push replaced, and reads only what is new since', (t) => {
    const repo = pushed(t, { accepted: 'PLANTED long ago' });
    // What a force push leaves: the old tip is on the origin, on no branch, and a fresh clone (as a workflow's) lacks it.
    const old = repo.onNoBranch();
    repo.commit('the new history');
    repo.git('push', '-q', 'origin', 'main');
    const fresh = join(repo.temp, 'fresh');
    repo.git('clone', '-q', `file://${repo.origin}`, fresh);
    assert.notEqual(spawnSync('git', ['cat-file', '-e', old], { cwd: fresh }).status, 0);
    assert.equal(repo.scan([old], { cwd: fresh }).status, 0, 'the accepted commit both have is not read again');
    repo.commit('PLANTED');
    repo.commit('removed');
    repo.git('push', '-q', 'origin', 'main');
    const next = join(repo.temp, 'next');
    repo.git('clone', '-q', `file://${repo.origin}`, next);
    assert.equal(repo.scan([old], { cwd: next }).status, 1);
  });

  test('reads all of the history when the replaced base is nowhere to be had', (t) => {
    const repo = pushed(t);
    repo.commit('PLANTED');
    repo.commit('removed');
    for (const base of ['12'.repeat(20), 'no-such-branch']) {
      const { status, output } = repo.scan([base]);
      assert.equal(status, 1, base);
      assert.match(output, /every commit/);
    }
  });

  test('reads what only a merge commit adds', (t) => {
    const repo = pushed(t);
    repo.git('checkout', '-q', '-b', 'side');
    repo.commit('side', 'side.txt');
    repo.git('checkout', '-q', 'main');
    repo.commit('main', 'main.txt');
    repo.git('merge', '-q', '--no-ff', '--no-commit', 'side');
    repo.commit('PLANTED');
    assert.equal(repo.git('rev-list', '--count', '--merges', 'HEAD'), '1');
    repo.commit('removed');
    assert.equal(repo.scan().status, 1);
    assert.equal(repo.scan([NO_COMMIT]).status, 1);
  });

  test('fails when the scanner does, even one that then says it found nothing, or when the clone lacks history', (t) => {
    const repo = pushed(t);
    // Gitleaks exits 0 when the `git log` it reads fails.
    for (const fails of ['0', '1', '126']) assert.equal(repo.scan([repo.base], { fails }).status, 2, `exit ${fails}`);
    assert.equal(repo.scan([], { fails: '0' }).status, 2);
    const shallow = join(repo.temp, 'shallow');
    repo.git('clone', '-q', '--depth', '1', `file://${repo.origin}`, shallow);
    assert.equal(repo.scan([NO_COMMIT], { cwd: shallow }).status, 2);
  });
});

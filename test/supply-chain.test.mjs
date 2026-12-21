// What the workflows and image builds run from outside the repository: pinned, so a moved tag can't change it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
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

// What the workflows and image builds run from outside the repository: pinned, so a moved tag can't change it.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (path) => readFileSync(join(root, path), 'utf8');
const WORKFLOWS = readdirSync(join(root, '.github/workflows')).map((name) => `.github/workflows/${name}`);
const DOCKERFILES = ['Dockerfile'];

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

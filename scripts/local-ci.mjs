import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, writeFileSync, realpathSync, rmSync, statfsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const shaPattern = /^[0-9a-f]{40}$/i;
const install = ['pnpm', 'install', '--frozen-lockfile'];
const mobile = ['pnpm', '-C', 'mobile'];
const mobileTest = [...mobile, 'test'];

// The jobs of .github/workflows/ci.yaml, and the check job of .github/workflows/mobile.yaml.
export const jobs = {
  test: [
    install,
    ['pnpm', 'check'],
    ['pnpm', 'test'],
    ['pnpm', 'build'],
    ['docker', 'build', '.'],
  ],
  // Without JELLYFIN_IMAGE, test:real runs every image scripts/jellyfin-versions.json pins: CI's whole matrix.
  'jellyfin-integration': [install, ['pnpm', 'test:real']],
  'seerr-integration': [install, ['pnpm', 'test:seerr']],
  'mobile-check': [
    [...mobile, 'install', '--frozen-lockfile'],
    [...mobile, 'typecheck'],
    [...mobile, 'lint'],
    mobileTest,
  ],
};
const usesDocker = ([program, script]) => program === 'docker' || script === 'test:real' || script === 'test:seerr';

export async function resolveTarget(target, repo, control) {
  if (shaPattern.test(target)) return target.toLowerCase();
  const pr = JSON.parse(await control(['gh', 'api', `repos/${repo}/pulls/${target}`]));
  if (pr.head?.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) {
    throw new Error('Refusing a PR from a fork or an unavailable head repository.');
  }
  if (!shaPattern.test(pr.head.sha)) throw new Error('Invalid PR head SHA.');
  await control(['git', 'fetch', '--no-tags', 'origin', `refs/pull/${target}/head`]);
  if (await control(['git', 'rev-parse', 'FETCH_HEAD']) !== pr.head.sha) {
    throw new Error('PR head changed during fetch. Run again.');
  }
  return pr.head.sha;
}

export async function runJobs({ sha, post, head, clean = async () => {}, execute, report, signal, timeout = 900_000 }) {
  const results = {};
  let postingFailed = false;
  async function status(name, state, detail) {
    if (!post) return;
    try {
      await report(name, state, detail);
    } catch {
      postingFailed = true;
    }
  }

  for (const name of Object.keys(jobs)) {
    if (!signal.aborted) await status(name, 'pending', 'Waiting or running on the dev host');
  }
  for (const [name, commands] of Object.entries(jobs)) {
    const deadline = performance.now() + timeout;
    let detail = 'Ran on the dev host';
    try {
      if (signal.aborted) throw new Error('Interrupted');
      await clean();
      for (const command of commands) {
        if (signal.aborted) throw new Error('Interrupted');
        if (await head() !== sha) throw new Error('Checkout SHA mismatch');
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error('Timed out');
        await execute(name, command, remaining);
        await clean();
      }
      if (signal.aborted) throw new Error('Interrupted');
      if (performance.now() >= deadline) throw new Error('Timed out');
      if (await head() !== sha) throw new Error('Checkout SHA mismatch');
      if (signal.aborted) throw new Error('Interrupted');
      if (performance.now() >= deadline) throw new Error('Timed out');
      results[name] = 'success';
    } catch (error) {
      results[name] = 'failure';
      detail = error.message;
    }
    await status(name, results[name], detail);
    console.log(`${name}: ${results[name]} (${detail})`);
  }
  return { results, postingFailed };
}

export async function withLock(path, run, initial = {}) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let owner = 'missing or unreadable';
    try {
      owner = JSON.stringify(JSON.parse(readFileSync(join(path, 'owner.json'), 'utf8')));
    } catch {
      // A competing process may still be initializing its record.
    }
    throw new Error(`Local CI is locked at ${path}. Owner: ${owner}
Wait if active. Confirm the owner is dead before recovery. Verify any job group belongs to that run before stopping it. Delete its checkout, run git worktree remove <checkout>, remove its containers, build image, temp directory and lock, then rerun the recorded SHA with --post if it was posting. See CONTRIBUTING.md.`);
  }
  try {
    const owner = { pid: process.pid, startTime: processStart(process.pid),
      bootId: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
      sha: null, temp: null, jobGroup: null, jobGroupStartTime: null, post: false, ...initial };
    const record = (update) => {
      Object.assign(owner, update);
      const next = join(path, 'owner.next');
      writeFileSync(next, JSON.stringify(owner), { mode: 0o600 });
      renameSync(next, join(path, 'owner.json'));
    };
    record({});
    return await run(record);
  } finally {
    rmSync(path, { recursive: true });
  }
}

function processStart(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
}

export async function withCheckout(parent, sha, control, run, record = () => {}) {
  const temp = mkdtempSync(join(parent, 'jellypass-ci-'));
  const checkout = join(temp, 'checkout');
  try {
    record({ temp });
    await control(['git', '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', checkout, sha]);
    return await run(checkout, temp);
  } finally {
    try {
      // Remove the owned checkout (including ignored install/build output) first.
      rmSync(checkout, { recursive: true, force: true });
      const registered = await control(['git', 'worktree', 'list', '--porcelain', '-z']);
      if (registered.split('\0').includes(`worktree ${checkout}`)) {
        await control(['git', 'worktree', 'remove', checkout]);
      }
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
}

function command([program, ...args], { cwd, env, log, timeout = 120_000, signal, record }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Interrupted'));
      return;
    }
    const child = spawn(program, args, {
      cwd, env, detached: true, stdio: ['ignore', log ?? 'pipe', log ?? 'ignore'],
    });
    let output = '';
    let stopReason;
    function stop(reason) {
      stopReason ??= reason;
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
      }
    }
    if (record && child.pid) {
      try {
        record({ jobGroup: child.pid, jobGroupStartTime: processStart(child.pid) });
      } catch (error) {
        if (error.code !== 'ENOENT') stop('Could not record job group');
      }
    }
    const interrupt = () => stop('Interrupted');
    signal?.addEventListener('abort', interrupt, { once: true });
    const timer = setTimeout(() => stop('Timed out'), timeout);
    child.stdout?.setEncoding('utf8').on('data', (data) => { output += data; });
    child.on('error', () => { stopReason ??= `Could not start ${program}`; });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', interrupt);
      if (stopReason || code !== 0) reject(new Error(stopReason ?? `${program} failed (exit ${code ?? 'signal'})`));
      else resolve(output.trim());
    });
  });
}

// Containers and the image outlive the docker CLI, so killing a job group leaves them behind. This docker goes first on
// PATH for the Docker steps and marks what they create; removeDockerLeftovers removes exactly that.
function writeDockerShim(dir, path, run) {
  mkdirSync(dir);
  writeFileSync(join(dir, 'docker'), `#!/bin/sh
PATH='${path}'
export PATH
case "$1" in
  run) shift; exec docker run --label 'jellypass-local-ci=${run}' "$@" ;;
  build) shift; exec docker build --tag 'jellypass-local-ci:${run}' "$@" ;;
  *) exec docker "$@" ;;
esac
`, { mode: 0o700 });
}

async function removeDockerLeftovers(run, docker) {
  const containers = await docker(['ps', '--all', '--quiet', '--filter', `label=jellypass-local-ci=${run}`]);
  if (containers) await docker(['rm', '--force', '--volumes', ...containers.split('\n')]);
  const image = `jellypass-local-ci:${run}`;
  if (await docker(['images', '--quiet', image])) await docker(['image', 'rm', image]);
}

// A port no other program on this host is using, instead of the test scripts' fixed defaults.
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer().on('error', reject).listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(String(port)));
    });
  });
}

function checkDisk(paths) {
  for (const path of paths) {
    const { bavail, bsize } = statfsSync(path);
    if (bavail * bsize < 5 * 1024 ** 3) {
      throw new Error('Local CI needs at least 5 GiB free on the temporary, log and pnpm store filesystems.');
    }
  }
}

export async function main(args, nodeBin = join(process.execPath, '..')) {
  const targets = args.filter((arg) => arg !== '--post');
  const [target] = targets;
  if (targets.length !== 1 || args.length > 2 || !(shaPattern.test(target) || /^[1-9]\d*$/.test(target))) {
    throw new Error('Usage: pnpm ci:local <PR number or full commit SHA> [--post]');
  }
  const post = args.includes('--post');
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, interrupt);
  // pnpm adds the caller's node_modules bins. Use only system tools and
  // the directory of the running Node installation for job entry points.
  const path = [nodeBin, '/usr/local/bin', '/usr/bin', '/bin'].join(delimiter);
  const control = (argv) => command(argv, { signal: controller.signal });
  const housekeeping = (argv) => command(argv, {});
  try {
    const root = await control(['git', 'rev-parse', '--show-toplevel']);
    const common = await control(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir']);
    const store = await control(['pnpm', 'store', 'path']);
    const scratch = realpathSync(tmpdir());
    const temporary = scratch === root || scratch.startsWith(`${root}/`) ? realpathSync('/tmp') : scratch;
    if (temporary === root || temporary.startsWith(`${root}/`)) {
      throw new Error('Set TMPDIR to a directory outside the caller checkout.');
    }
    checkDisk([temporary, root, store]);
    await withLock(join(common, 'local-ci.lock'), async (record) => {
      let repo;
      if (post || !shaPattern.test(target)) {
        const origin = await control(['git', 'remote', 'get-url', 'origin']);
        repo = origin.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/)?.[1];
        if (!repo) throw new Error('Expected a GitHub origin repository.');
      }
      const sha = await resolveTarget(target, repo, control);
      record({ sha });
      const logs = join(root, '.local-ci');
      mkdirSync(logs, { recursive: true, mode: 0o700 });
      const logDir = mkdtempSync(join(logs, `${sha.slice(0, 12)}-`));
      for (const name of Object.keys(jobs)) {
        closeSync(openSync(join(logDir, `${name}.log`), 'wx', 0o600));
      }
      console.log(`Local CI on ${sha}\nLogs: ${logDir}`);
      const started = performance.now();
      const { results, postingFailed } = await withCheckout(temporary, sha, housekeeping, async (checkout, temp) => {
        const home = join(temp, 'home');
        mkdirSync(home, { mode: 0o700 });
        const env = { PATH: path, HOME: home, TMPDIR: temp, CI: 'true', pnpm_config_store_dir: store, EXPO_NO_TELEMETRY: '1' };
        const run = basename(temp);
        const shims = join(temp, 'bin');
        writeDockerShim(shims, path, run);
        const git = (args) => command(['git', ...args], { cwd: checkout, env, signal: controller.signal });
        return runJobs({
          sha, post, signal: controller.signal,
          head: () => git(['rev-parse', 'HEAD']),
          clean: async () => {
            if (await git(['status', '--porcelain', '--untracked-files=no'])) {
              throw new Error('Job left tracked changes in the checkout');
            }
          },
          report: (name, state, detail) => command([
            'gh', 'api', '--method', 'POST', `repos/${repo}/statuses/${sha}`,
            '-f', `context=local/${name}`, '-f', `state=${state}`, '-f', `description=${detail}`,
          ], { timeout: 15_000 }),
          execute: async (name, argv, timeout) => {
            checkDisk([temporary, root, store]);
            const log = openSync(join(logDir, `${name}.log`), 'a', 0o600);
            const docker = usesDocker(argv);
            try {
              const jobEnv = { ...env };
              if (docker) {
                const port = await freePort();
                Object.assign(jobEnv, { PATH: [shims, path].join(delimiter), JELLYFIN_PORT: port, SEERR_PORT: port });
              }
              // The heap limit mobile.yaml sets for Jest only.
              if (argv === mobileTest) jobEnv.NODE_OPTIONS = '--max-old-space-size=3072';
              await command(argv, {
                cwd: checkout, timeout, log, record, signal: controller.signal,
                env: jobEnv,
              });
            } finally {
              closeSync(log);
              record({ jobGroup: null, jobGroupStartTime: null });
              if (docker) await removeDockerLeftovers(run, (args) => command(['docker', ...args], { env }));
            }
          },
        });
      }, record);
      console.log(`Finished in ${Math.round((performance.now() - started) / 1000)}s.`);
      if (postingFailed) console.error('One or more GitHub status updates failed.');
      if (postingFailed || controller.signal.aborted || Object.values(results).includes('failure')) process.exitCode = 1;
    }, { post, sha: shaPattern.test(target) ? target.toLowerCase() : null });
  } finally {
    for (const signal of signals) process.off(signal, interrupt);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`Local CI: ${error.message}`);
    process.exitCode = 1;
  });
}

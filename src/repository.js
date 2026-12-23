import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { read } from './monitor.helpers.js';

/** Tirion: Validates an HTTPS GitHub repository URL, removes any trailing .git suffix, and returns the lowercase owner and repository separated by a slash. */
export function projectName(url) {
  if (typeof url !== 'string' || url.length > 180)
    throw new Error('Invalid repository');
  const match =
    /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9_.-]{1,104})\/?$/i.exec(
      url,
    );
  const repo = match?.[2].replace(/\.git$/i, '');
  if (!repo || repo.endsWith('.') || repo.length > 100)
    throw new Error('Invalid repository');
  return `${match[1]}/${repo}`.toLowerCase();
}

/** Tirion: Returns an absolute path under the runs directory's repositories folder using the project's hexadecimal SHA-256 hash as the directory name. */
export function workspace(runs, project) {
  const key = createHash('sha256').update(project).digest('hex');
  return resolve(runs, 'repositories', key);
}

// Keep subprocesses independent of dashboard/provider credentials and user Git helpers.
export function childEnvironment(home) {
  const env = {
    HOME: home,
    USERPROFILE: home,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, 'empty.gitconfig'),
  };
  for (const key of [
    'PATH',
    'SystemRoot',
    'TEMP',
    'TMP',
    'PATHEXT',
    'ComSpec',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

/** Tirion: Creates a temporary directory, clones the latest GitHub revision without tags, validates the commit hash, and returns the source path and hash. */
export function checkout(dir, project, run = execFileSync) {
  mkdirSync(dir, { recursive: true });
  const attempt = mkdtempSync(join(dir, 'checkout-'));
  const root = join(attempt, 'source');
  const options = {
    cwd: attempt,
    env: childEnvironment(attempt),
    timeout: 120000,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  run(
    'git',
    [
      '-c',
      'credential.helper=',
      '-c',
      'http.followRedirects=false',
      '-c',
      'core.symlinks=false',
      'clone',
      '--depth=1',
      '--no-tags',
      '--',
      `https://github.com/${project}.git`,
      root,
    ],
    options,
  );
  const revision = run(
    'git',
    ['-C', root, 'rev-parse', 'HEAD'],
    options,
  ).trim();
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('Invalid revision');
  return { root, revision };
}

/** Tirion: Reads the root package.json and merges development, regular, and optional dependencies, rejecting workspaces, existing node_modules, or more than 100 distinct dependencies. */
export function manifest(root) {
  const file = join(root, 'package.json');
  if (!lstatSync(file).isFile())
    throw new Error('Expected a root npm manifest');
  const data = JSON.parse(read(file));
  if (data.workspaces || existsSync(join(root, 'node_modules')))
    throw new Error('Unsupported repository layout');
  const items = {
    ...data.devDependencies,
    ...data.dependencies,
    ...data.optionalDependencies,
  };
  if (Object.keys(items).length > 100) throw new Error('Too many dependencies');
  return items;
}

/** Tirion: Writes timestamped JSON to a temporary file and renames it to result.json, retrying certain access or busy errors up to five times with increasing delays. */
export function record(dir, data) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'result.json');
  writeFileSync(
    `${path}.tmp`,
    JSON.stringify({ ...data, time: new Date().toISOString() }),
    { flush: true },
  );
  // Windows may briefly hold a shared handle while the dashboard reads the last snapshot.
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(`${path}.tmp`, path);
      return;
    } catch (error) {
      if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * 2 ** attempt);
    }
  }
}

/** Tirion: Reads saved JSON results from repository directories named with 64 lowercase hexadecimal characters and returns them sorted from newest to oldest. */
export function projects(runs) {
  const base = join(runs, 'repositories');
  if (!existsSync(base)) return [];
  const list = [];
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
    const text = read(join(base, entry.name, 'result.json'));
    if (text) list.push(JSON.parse(text));
  }
  return list.sort((a, b) => b.time.localeCompare(a.time));
}

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { childEnvironment, manifest } from './repository.js';
import { projectDigest } from './project-files.js';

/** Tirion: Recursively finds JavaScript test and spec files, skips dependency, Git, update and coverage directories, and returns sorted relative paths. */
export function discover(root) {
  const files = [];
  function visit(dir) {
    for (const item of readdirSync(join(root, dir), { withFileTypes: true })) {
      const name = join(dir, item.name);
      if (
        item.isDirectory() &&
        !['node_modules', '.git', '.update-work', 'coverage'].includes(
          item.name,
        )
      )
        visit(name);
      if (item.isFile() && /\.(test|spec)\.[cm]?js$/.test(item.name))
        files.push(`.${process.platform === 'win32' ? '\\' : '/'}${name}`);
    }
  }
  visit('');
  return files.sort((a, b) => a.localeCompare(b));
}

/** Tirion: Returns the npm executable path from the environment or falls back to the npm CLI bundled with Node.js. */
export function npmPath() {
  return (
    process.env.npm_execpath ||
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  );
}

/** Tirion: Rejects lockfiles without package metadata, with Omega references, or with invalid package paths, linked dependencies, nonpublic registry sources or missing integrity data. */
function assertLock(root) {
  const lock = JSON.parse(
    readFileSync(join(root, 'package-lock.json'), 'utf8'),
  );
  if (!lock.packages || /@omega(?:\/|%2f)/i.test(JSON.stringify(lock)))
    throw new Error('Unsupported lockfile');
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (
      path &&
      (!path.startsWith('node_modules/') ||
        path.includes('..') ||
        path.includes('\\') ||
        entry.link ||
        !entry.resolved?.startsWith('https://registry.npmjs.org/') ||
        !entry.integrity)
    )
      throw new Error('Only public registry packages supported');
  }
}

/** Tirion: Validates dependencies and reserved paths, computes a project digest, moves aside npm and scanner settings, creates a lockfile if needed, validates it, installs dependencies and ensures the dependency directory exists. */
export function prepare(root, run) {
  const items = manifest(root);
  if (
    Object.entries(items).some(
      ([name, spec]) =>
        name.toLowerCase().startsWith('@omega/') || !semver.validRange(spec),
    )
  )
    throw new Error('Unsupported dependency');
  if (
    existsSync(join(root, '.update-work')) ||
    existsSync(join(root, 'npm-shrinkwrap.json'))
  )
    throw new Error('Reserved path');
  projectDigest(root);
  // Never use a downloaded registry configuration or scanner configuration.
  for (const file of ['.npmrc', 'sonar-project.properties']) {
    if (existsSync(join(root, file)))
      renameSync(join(root, file), join(dirname(root), `original-${file}`));
  }
  if (!existsSync(join(root, 'package-lock.json')))
    run(root, ['install', '--package-lock-only']);
  assertLock(root);
  run(root, ['ci']);
  mkdirSync(join(root, 'node_modules'), { recursive: true });
}

// Never delegate coverage or quality gates to scripts selected by the target.
export function commands(home, key, execute = execFileSync) {
  return (cwd, args) => {
    const env = childEnvironment(home);
    const options = {
      cwd,
      env,
      timeout: 600000,
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    };
    const call = (argv) => execute(process.execPath, argv, options);
    if (args[0] !== 'run') {
      if (args[0] === 'ci') assertLock(cwd);
      return call([
        npmPath(),
        ...args,
        '--ignore-scripts',
        '--package-lock=true',
        '--no-audit',
        '--no-fund',
        '--fetch-retries=1',
      ]);
    }
    if (args[1] === 'test:coverage') {
      const files = discover(cwd);
      if (!files.length) throw new Error('No supported Node tests');
      const text = call([
        '--test',
        '--experimental-test-coverage',
        '--test-reporter=spec',
        '--test-reporter-destination=stdout',
        '--test-reporter=lcov',
        '--test-reporter-destination=lcov.info',
        ...files,
      ]);
      if (!/^ℹ pass [1-9]/m.test(text)) throw new Error('No passing tests');
      return text;
    }
    if (
      args[1] !== 'sonar' ||
      !process.env.SONAR_HOST_URL ||
      !process.env.SONAR_TOKEN
    )
      throw new Error('Missing quality gate');
    options.env = { ...process.env, NIGHTSHIFT_STAGED: '1' };
    return call([fileURLToPath(new URL('./sonar.js', import.meta.url)), key]);
  };
}

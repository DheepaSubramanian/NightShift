import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { projectDigest, projectInputs } from './project-files.js';
import { promote } from './transaction.js';

const inputs = [
  'package.json',
  'package-lock.json',
  'src',
  'test',
  'sonar-project.properties',
];
const read = (dir, name) => readFileSync(join(dir, name), 'utf8');
const lock = (dir) => JSON.parse(read(dir, 'package-lock.json')).packages;

/** Tirion: Computes a hexadecimal SHA-256 digest of the SonarQube configuration and the sorted paths and contents of JavaScript files under src and test. */
function sourceDigest(dir) {
  const hash = createHash('sha256').update(
    read(dir, 'sonar-project.properties'),
  );
  for (const folder of ['src', 'test']) {
    const base = join(dir, folder);
    for (const file of readdirSync(base, { recursive: true }).sort()) {
      if (file.endsWith('.js')) hash.update(file).update(read(base, file));
    }
  }
  return hash.digest('hex');
}

/** Tirion: Rejects dependency tree changes, unsupported package sources or installation requirements, unexpected lockfile changes, and missing or incorrect target versions. */
export function verifyLock(before, after, batch) {
  const targets = new Map(batch.map((row) => [row.name, row.to]));
  const core = targets.get('@future-agi/omega-core');
  if (core) targets.set('@future-agi/omega-studio-protocol', core);
  if (
    !isDeepStrictEqual(new Set(Object.keys(before)), new Set(Object.keys(after)))
  ) {
    throw new Error('Dependency tree changed; automatic update blocked');
  }
  for (const [path, entry] of Object.entries(after)) {
    if (!path) continue;
    const name = path.slice('node_modules/'.length);
    const expected = targets.get(name);
    const tarball = `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${entry.version}.tgz`;
    if (
      name.includes('/node_modules/') ||
      /@omega\//i.test(name) ||
      entry.name ||
      entry.resolved !== tarball ||
      !entry.integrity?.startsWith('sha512-') ||
      entry.hasInstallScript ||
      entry.inBundle
    ) {
      throw new Error(
        `Unsupported package source or install requirements: ${name}`,
      );
    }
    if (
      expected
        ? entry.version !== expected
        : !isDeepStrictEqual(entry, before[path])
    ) {
      throw new Error(`Unexpected lockfile change: ${name}`);
    }
  }
  for (const row of batch) {
    if (after[`node_modules/${row.name}`]?.version !== row.to)
      throw new Error(`Missing ${row.name}`);
  }
}

/** Tirion: Runs npm synchronously with a ten-minute timeout, marks Sonar runs as staged, removes the Sonar token from other runs, optionally captures and prints output, and rethrows errors. */
export function npm(cwd, args, capture = false) {
  const env = { ...process.env };
  if (args.includes('sonar')) env.NIGHTSHIFT_STAGED = '1';
  else delete env.SONAR_TOKEN;
  const stdio = capture ? ['inherit', 'pipe', 'inherit'] : 'inherit';
  try {
    const output = execFileSync(
      process.execPath,
      [process.env.npm_execpath, ...args],
      {
        cwd,
        env,
        stdio,
        timeout: 600000,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    if (capture) process.stdout.write(output);
    return output;
  } catch (error) {
    if (capture && error.stdout) process.stdout.write(error.stdout);
    throw error;
  }
}

/** Tirion: Updates a dependency version only if the package appears in exactly one dependency group and its current version matches the expected value. */
function updatePin(manifest, row) {
  const groups = [
    manifest.dependencies,
    manifest.devDependencies,
    manifest.optionalDependencies,
  ].filter((group) => group && Object.hasOwn(group, row.name));
  if (groups.length !== 1 || groups[0][row.name] !== row.from)
    throw new Error(`Pin changed: ${row.name}`);
  groups[0][row.name] = row.to;
}

/** Tirion: Stages dependency updates in a separate directory, validates the lockfile, installs dependencies, checks the tree, runs coverage tests and SonarQube when configured, and checks for source changes before applying updates. */
export function stage(root, batch, apply, log, run = npm, external = false) {
  const candidate = join(root, '.update-work', 'candidate');
  const digestOf = external ? (dir) => projectDigest(dir, false) : sourceDigest;
  const digest = digestOf(root);
  const original = read(root, 'package.json');
  const originalLock = read(root, 'package-lock.json');
  for (const name of external ? projectInputs(root) : inputs)
    cpSync(join(root, name), join(candidate, name), { recursive: true });
  const manifest = JSON.parse(original);
  for (const row of batch) updatePin(manifest, row);
  const proposed = JSON.stringify(manifest, null, 2) + '\n';
  writeFileSync(join(candidate, 'package.json'), proposed);
  const flags = [
    '--ignore-scripts',
    '--strict-peer-deps',
    '--engine-strict',
    '--no-audit',
    '--no-fund',
  ];
  log('resolve');
  run(candidate, ['install', '--package-lock-only', ...flags]);
  const proposedLock = read(candidate, 'package-lock.json');
  verifyLock(JSON.parse(originalLock).packages, lock(candidate), batch);
  log('install');
  run(candidate, ['ci', ...flags]);
  log('tree');
  run(candidate, ['ls', '--all']);
  log('tests');
  run(candidate, ['run', 'test:coverage', '--ignore-scripts']);
  if (!process.env.SONAR_HOST_URL || !process.env.SONAR_TOKEN)
    return 'deferred: missing SonarQube configuration';
  log('sonarqube');
  run(candidate, ['run', 'sonar', '--ignore-scripts']);
  log('SonarQube gate passed');
  if (!apply) return 'validated: dry run';
  if (digestOf(root) !== digest || digestOf(candidate) !== digest)
    throw new Error('Source changed during checks');
  if (
    read(root, 'package.json') !== original ||
    read(root, 'package-lock.json') !== originalLock ||
    read(candidate, 'package.json') !== proposed ||
    read(candidate, 'package-lock.json') !== proposedLock
  ) {
    throw new Error('Manifest or lockfile changed during checks');
  }
  log('promote');
  promote(root);
  return 'applied';
}

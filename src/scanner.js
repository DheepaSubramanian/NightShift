import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import semver from 'semver';

const execute = promisify(execFile);
const packageName = /^(?:@[a-z0-9_-][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;

/** Tirion: Reads the installed package version, returns null for an invalid name or missing file, and rethrows other errors. */
function installedVersion(root, name) {
  if (!packageName.test(name)) return null;
  try {
    return JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8')).version;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** Tirion: Lists direct dependencies with their declared ranges, installed versions and locked versions, rejecting lockfiles without package entries. */
export function inventory(root) {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  if (!lock.packages) throw new Error('Expected npm lockfile version 2 or 3');
  const direct = { ...manifest.devDependencies, ...manifest.dependencies, ...manifest.optionalDependencies };
  return Object.entries(direct).map(([name, range]) => ({
    name, range, installed: installedVersion(root, name),
    locked: lock.packages[`node_modules/${name}`]?.version ?? null,
  }));
}

/** Tirion: Queries npm for the latest package version and release metadata, returning a version object if the response is a string. */
export async function lookup(name) {
  const args = [process.env.npm_execpath, 'view', `${name}@latest`, 'version', 'engines',
    'peerDependencies', 'peerDependenciesMeta', 'releaseNotes', 'deprecated', 'time', '--json', '--fetch-retries=1'];
  const { stdout } = await execute(process.execPath, args, { timeout: 45000, windowsHide: true });
  const data = JSON.parse(stdout);
  return typeof data === 'string' ? { version: data } : data;
}

/** Tirion: Reports incompatible Node versions, deprecated releases and missing or incompatible peer dependencies, ignoring absent optional peers. */
function compatibility(root, metadata) {
  const issues = [];
  const node = metadata.engines?.node;
  if (node && !semver.satisfies(process.version, node)) issues.push(`Requires Node ${node}`);
  if (metadata.deprecated) issues.push('Deprecated release');
  for (const [peer, range] of Object.entries(metadata.peerDependencies ?? {})) {
    const version = installedVersion(root, peer);
    if (!version && metadata.peerDependenciesMeta?.[peer]?.optional) continue;
    if (!semver.satisfies(version, range)) issues.push(`Requires peer ${peer}@${range}`);
  }
  return issues;
}

/** Tirion: Blocks Omega packages, rejects unsupported names or ranges, compares installed and latest versions, and reports update status, compatibility issues and available release details. */
export async function inspect(root, item, query = lookup) {
  const { name, range, installed, locked } = item;
  if (name.toLowerCase().startsWith('@omega/')) return { ...item, status: 'blocked' };
  if (!packageName.test(name) || !semver.validRange(range)) return { ...item, status: 'unsupported' };
  const metadata = await query(name);
  const latest = semver.valid(metadata.version);
  if (!latest) throw new Error(`Invalid registry version for ${name}`);
  const issues = compatibility(root, metadata);
  if (!locked || installed !== locked) issues.push('Installation and lockfile need reconciliation');
  if (semver.prerelease(latest)) issues.push('Prerelease');
  if (!semver.satisfies(latest, range)) issues.push('Outside declared range');
  const result = { ...item, latest, issues, published: metadata.time?.[latest] ?? null };
  if (!semver.valid(installed)) return { ...result, status: 'missing-or-invalid' };
  if (semver.gt(latest, installed)) {
    if (typeof metadata.releaseNotes === 'string') result.releaseNotes = metadata.releaseNotes.slice(0, 4000);
    return { ...result, status: 'update', type: semver.diff(installed, latest) };
  }
  return { ...result, status: semver.eq(latest, installed) ? 'current' : 'ahead' };
}

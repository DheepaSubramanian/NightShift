import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ignored = new Set([
  '.git',
  '.update-work',
  'node_modules',
  '.scannerwork',
  'coverage',
  'lcov.info',
  '.npmrc',
  'sonar-project.properties',
]);

/** Tirion: Returns sorted top-level directory entries, excluding ignored names and names starting with .env. */
export function projectInputs(root) {
  return readdirSync(root)
    .filter((name) => !ignored.has(name) && !name.startsWith('.env'))
    .sort();
}

/** Tirion: Recursively computes a hexadecimal SHA-256 hash of sorted file paths, sizes and contents, skipping ignored and .env-prefixed root entries and optionally package manifests, and rejecting unsupported links. */
export function projectDigest(root, includeManifest = true) {
  const hash = createHash('sha256');
  function visit(name) {
    const entries = readdirSync(join(root, name), { withFileTypes: true }).sort(
      (a, b) => a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (!name && (ignored.has(entry.name) || entry.name.startsWith('.env')))
        continue;
      if (
        !name &&
        !includeManifest &&
        ['package.json', 'package-lock.json'].includes(entry.name)
      )
        continue;
      const file = join(name, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) {
        const bytes = readFileSync(join(root, file));
        hash.update(JSON.stringify([file, bytes.length])).update(bytes);
      } else throw new Error('Unsupported project link');
    }
  }
  visit('');
  return hash.digest('hex');
}

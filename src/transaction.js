import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const entries = ['package.json', 'package-lock.json', 'node_modules'];

// A journal directory is present only until all three moves have committed.
// Recovery must run before importing any dependency from node_modules.
export function recover(root) {
  const work = join(root, '.update-work');
  const backup = join(work, 'rollback');
  if (!existsSync(backup)) return false;
  for (const name of entries) {
    const saved = join(backup, name);
    if (!existsSync(saved)) continue;
    const target = join(root, name);
    if (existsSync(target)) renameSync(target, join(work, 'candidate', name));
    renameSync(saved, target);
  }
  rmSync(backup, { recursive: true });
  return true;
}

/** Tirion: It backs up each existing entry, replaces it with a staged version, and marks the backup as committed on success or attempts recovery and rethrows the error if a move fails. */
export function promote(root) {
  const work = join(root, '.update-work');
  const backup = join(work, 'rollback');
  mkdirSync(backup);
  try {
    for (const name of entries) {
      const target = join(root, name);
      renameSync(target, join(backup, name));
      renameSync(join(work, 'candidate', name), target);
    }
    renameSync(backup, join(work, 'committed'));
  } catch (error) {
    recover(root);
    throw error;
  }
}

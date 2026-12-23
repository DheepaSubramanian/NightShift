import { copyFileSync, cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { classify, identity, probe } from './flake-probe.js';
import { repetitions } from './flake-checkpoint.js';

// Only replace the port literal on a single loopback listener inside the failing test.
// Keep the test client, assertions and all timeout settings unchanged.
export function portRepair(source, finding) {
  if (finding.state !== 'flaky' || !finding.errors.length || finding.errors.some(code => code !== 'EADDRINUSE')) return;
  const lines = source.split('\n');
  const start = finding.line - 1;
  if (!/^test\(['"`]/.test(lines[start])) return;
  const end = lines.findIndex((line, i) => i > start && /^\}\);\s*$/.test(line));
  if (end < 0) return;
  const body = lines.slice(start, end).join('\n');
  const matches = [...body.matchAll(/^ +([a-zA-Z_$][\w$]*)\.listen\(([1-9]\d{1,4}), ['"]127\.0\.0\.1['"]\);\r?$/gm)];
  if (matches.length !== 1) return;
  const [statement, server, port] = matches[0];
  if (!body.includes(`${server}.address().port`) || body.split(port).length !== 2) return;
  if (source.split(statement).length !== 2) return;
  return source.replace(statement, () => statement.replace(`listen(${port},`, 'listen(0,'));
}

/** Tirion: Copies the source code, tests, package files, Sonar configuration and installed dependencies into a destination directory. */
function isolatedCopy(root, dest) {
  for (const name of ['src', 'test', 'package.json', 'package-lock.json', 'sonar-project.properties']) {
    cpSync(join(root, name), join(dest, name), { recursive: true });
  }
  cpSync(join(root, 'node_modules'), join(dest, 'node_modules'), { recursive: true });
}

/** Tirion: Tests a proposed fix for one unstable test in an isolated copy and applies it only if repeated runs preserve the test inventory, all tests are stable and neither file has changed. */
export async function verifyRepair(root, findings, count, log, run = probe, report = {}, checkpointDir, ensureCurrent = () => {}) {
  const issues = findings.filter(item => item.state !== 'stable');
  if (issues.length !== 1) return 'No change: repair requires one isolated failure and a complete suite';
  const [issue] = issues;
  if (!/^test\/[\w.-]+\.test\.js$/.test(issue.file)) return 'No change: unsupported test path';
  const file = join(root, issue.file);
  const original = readFileSync(file, 'utf8');
  const candidate = portRepair(original, issue);
  if (!candidate) return 'No change: no matching safe repair';
  const dir = mkdtempSync(join(tmpdir(), 'nightshift-repair-'));
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    isolatedCopy(root, dir);
    writeFileSync(join(dir, issue.file), candidate);
    const expected = new Set(findings.map(identity));
    const samples = await repetitions({ dir: checkpointDir ?? join(dir, 'verification'), count, log,
      phase: 'Verify repair', run: () => run(dir) });
    for (const sample of samples) {
      const result = classify([sample]);
      if (result.length !== expected.size || result.some(row => !expected.has(identity(row)) || row.state !== 'stable')) {
        return 'No change: candidate failed validation or changed test inventory';
      }
    }
    ensureCurrent();
    if (readFileSync(file, 'utf8') !== original) throw new Error('Test changed during verification');
    copyFileSync(join(dir, issue.file), temporary);
    if (readFileSync(temporary, 'utf8') !== candidate) throw new Error('Candidate changed during verification');
    const lines = original.split('\n');
    const revised = candidate.split('\n');
    const index = lines.findIndex((text, i) => text !== revised[i]);
    renameSync(temporary, file);
    report.change = { line: index + 1, before: lines[index].trim(), after: revised[index].trim() };
    report.verified = count;
    return 'Fixed: replaced conflicting loopback port with an OS-assigned port';
  } finally {
    rmSync(temporary, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

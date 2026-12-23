import { fork } from 'node:child_process';
import { resolve, join } from 'node:path';
import { projectName, projects, workspace } from './repository.js';
import { reviewQueue } from './reviews.js';

/** Tirion: Starts a child process with the resolved base path and serialized request, and returns a promise that resolves on a successful exit or rejects on failure. */
export function launch(base, request) {
  const worker = fork(
    new URL('./repository-worker.js', import.meta.url),
    [resolve(base), JSON.stringify(request)],
    { execArgv: [] },
  );
  return new Promise((ok, fail) => {
    worker.once('error', fail);
    worker.once('close', (code) =>
      code === 0 ? ok() : fail(new Error('Repository job failed')),
    );
  });
}

/** Tirion: Runs nightly maintenance sequentially for projects with nightly updates enabled and a recorded revision, logging failures and continuing to the next project. */
export async function nightlyProjects(base, start = launch) {
  for (const row of projects(base)) {
    if (!row.nightly || !row.revision) continue;
    try {
      await start(base, {
        url: `https://github.com/${row.project}`,
        trusted: true,
        ai: row.ai,
        nightly: true,
      });
    } catch {
      console.error(`Repository maintenance failed: ${row.project}`);
    }
  }
}

/** Tirion: Opens the project's review queue, passes it to the supplied action, and closes it even if the action throws. */
function withQueue(base, project, action) {
  const queue = reviewQueue(join(workspace(base, project), 'reports'));
  try {
    return action(queue);
  } finally {
    queue.close();
  }
}

/** Tirion: Creates an HTTP handler that tracks running repository jobs, lists projects and reviews, validates incoming requests, and prevents concurrent jobs for the same project. */
export function repositoryApi(base, start = launch) {
  const active = new Set();
  function begin(request, project) {
    active.add(project);
    Promise.resolve()
      .then(() => start(base, request))
      .catch(() => console.error('Repository job failed:', project))
      .finally(() => active.delete(project));
  }
  function list() {
    const rows = projects(base);
    for (const project of active)
      if (!rows.some((row) => row.project === project))
        rows.unshift({ project, step: 'Starting' });
    return rows.map((row) => ({
      ...row,
      status: active.has(row.project) ? 'Running' : row.status,
      reviews: withQueue(base, row.project, (queue) => queue.list()),
    }));
  }
  return async (req, res, host) => {
    if (req.method === 'GET') {
      const body = JSON.stringify(list());
      return res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(body);
    }
    if (
      req.method !== 'POST' ||
      req.headers.origin !== `http://${host}` ||
      req.headers['x-nightshift-repository'] !== '1' ||
      req.headers['content-type'] !== 'application/json'
    )
      return res.writeHead(403).end();
    let text = '';
    for await (const chunk of req) {
      text += chunk;
      if (text.length > 2048) return res.writeHead(413).end();
    }
    try {
      const { url, trusted, ai, nightly, id, decision } = JSON.parse(text);
      const project = projectName(url);
      if (active.has(project)) return res.writeHead(409).end();
      if (id !== undefined || decision !== undefined) {
        if (
          !/^[a-f0-9]{64}$/.test(id) ||
          !['Approved', 'Rejected', 'Retry'].includes(decision) ||
          !projects(base).some((row) => row.project === project && row.revision)
        )
          return res.writeHead(400).end();
        const saved = withQueue(base, project, (queue) =>
          decision === 'Retry' ? queue.retry(id) : queue.decide(id, decision),
        );
        if (!saved) return res.writeHead(409).end();
        if (decision !== 'Rejected')
          begin({ url, trusted: true, review: true }, project);
      } else {
        if (trusted !== true) return res.writeHead(403).end();
        begin(
          { url, trusted: true, nightly: nightly === true, ai: ai === true },
          project,
        );
      }
      return res.writeHead(202).end();
    } catch {
      return res.writeHead(400).end();
    }
  };
}

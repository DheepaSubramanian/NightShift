import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fork } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { repositoryApi } from './repository-api.js';
import { snapshot } from './monitor.js';
import { reviewRun } from './review-report.js';
import { reviewQueue } from './reviews.js';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']],
]);

/** Tirion: Validates report fields, status and timestamp, then prefixes the ID with agent: and converts the timestamp to ISO format, throwing an error for invalid input. */
function normalize(input) {
  const { id, agent, project, time, status, summary } = input;
  const valid = [id, agent, project, summary].every(
    (value) => typeof value === 'string' && value.trim() && value.length <= 240,
  );
  if (
    !valid ||
    !['Completed', 'Failed', 'Deferred', 'Running'].includes(status) ||
    !Number.isFinite(Date.parse(time))
  ) {
    throw new Error('Invalid agent report');
  }
  return { id: `agent:${id}`, agent, project, time: new Date(time).toISOString(), status, summary };
}

/** Tirion: Rejects requests with an origin, incorrect content type, oversized body or invalid report, then stores valid events and returns 201 for new records or 200 for duplicates. */
async function receive(req, db, res) {
  if (req.headers.origin || req.headers['content-type']?.split(';')[0] !== 'application/json')
    return res.writeHead(403).end();
  let text = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 8192) return res.writeHead(413).end();
  }
  let event;
  try {
    event = normalize(JSON.parse(text));
  } catch {
    return res.writeHead(400).end();
  }
  const result = db
    .prepare('INSERT OR IGNORE INTO events VALUES (?, ?)')
    .run(event.id, JSON.stringify(event));
  res.writeHead(result.changes ? 201 : 200).end();
}

/** Tirion: Checks immediately and every five seconds for approved, unpaused reviews, starts one worker at a time, logs errors and stops polling when the server closes. */
function watchReviews(server, queue) {
  let active = false;
  function poll() {
    if (active) return;
    try {
      if (!queue.list().some((row) => row.status === 'Approved' && !row.paused)) return;
      const worker = fork(new URL('./beautify.js', import.meta.url), ['--next'], {
        execArgv: [],
        env: { ...process.env, RUNS_DIRECTORY: resolve(queue.runs) },
      });
      active = true;
      worker.once('error', (error) => console.error('Review worker unavailable:', error.message));
      worker.once('close', () => {
        active = false;
      });
    } catch (error) {
      console.error('Review queue unavailable:', error.message);
    }
  }
  const timer = setInterval(poll, 5000);
  server.once('close', () => clearInterval(timer));
  poll();
}

/** Tirion: Creates a review queue, SQLite event store and HTTP server that checks request headers, handles review decisions and agent reports, and optionally serves repository requests. */
export function dashboard(root, { autoApply = false, repositories = autoApply, launchProject } = {}) {
  const handleRepository = repositoryApi(root, launchProject);
  mkdirSync(root, { recursive: true });
  const queue = reviewQueue(root);
  const db = new DatabaseSync(join(root, 'monitor.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, payload TEXT NOT NULL)');
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const host = `127.0.0.1:${server.address().port}`;
      if (req.headers.host !== host) return res.writeHead(403).end();
      if (repositories && req.url === '/api/repositories') return await handleRepository(req, res, host);
      const decision = /^\/api\/reviews\/([a-f0-9]{64})\/(Approved|Rejected|Retry)$/.exec(req.url);
      if (req.method === 'POST' && decision) {
        if (req.headers.origin !== `http://${host}` || req.headers['x-nightshift-review'] !== '1') {
          return res.writeHead(403).end();
        }
        const saved =
          decision[2] === 'Retry'
            ? queue.retry(decision[1])
            : queue.decide(decision[1], decision[2]);
        return res.writeHead(saved ? 204 : 409).end();
      }
      if (req.method === 'GET' && req.url === '/api/reviews') {
        return res
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify(queue.list()));
      }
      if (req.method === 'POST' && req.url === '/api/v1/agent-events')
        return await receive(req, db, res);
      if (req.method !== 'GET') return res.writeHead(405).end();
      if (req.url === '/api/runs') {
        const data = snapshot(root);
        for (const row of queue.list()) data.runs.push(reviewRun(root, row, data.warnings));
        const extra = db.prepare('SELECT payload FROM events ORDER BY rowid DESC LIMIT 1000').all();
        for (const row of extra) data.runs.push(JSON.parse(row.payload));
        data.runs.sort((a, b) => b.time.localeCompare(a.time));
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
      }
      const asset = assets.get(req.url);
      if (!asset) return res.writeHead(404).end();
      const bytes = readFileSync(new URL(`../dashboard/${asset[0]}`, import.meta.url));
      res.writeHead(200, { 'Content-Type': `${asset[1]}; charset=utf-8` }).end(bytes);
    } catch {
      res.writeHead(500).end();
    }
  });
  if (autoApply) server.once('listening', () => watchReviews(server, queue));
  server.on('close', () => {
    queue.close();
    db.close();
  });
  return server;
}

if (import.meta.main) {
  const server = dashboard(resolve(process.env.RUNS_DIRECTORY || 'runs'), { autoApply: true });
  server.listen(4317, '127.0.0.1', () =>
    console.log('NightShift Control Center: http://127.0.0.1:4317'),
  );
}

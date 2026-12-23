import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Tirion: Returns the SHA-256 hash of the proposal’s JSON representation as a hexadecimal string. */
export function proposalId(proposal) {
  return createHash('sha256').update(JSON.stringify(proposal)).digest('hex');
}

/** Tirion: Initializes a SQLite database for reviews and jobs and provides methods to list reviews, add proposals, track job progress, and retry paused jobs with approved proposals. */
export function reviewQueue(runs) {
  mkdirSync(runs, { recursive: true });
  const db = new DatabaseSync(join(runs, 'reviews.sqlite'));
  db.exec(`CREATE TABLE IF NOT EXISTS reviews (
    id TEXT PRIMARY KEY, proposal TEXT NOT NULL, status TEXT NOT NULL,
    created TEXT NOT NULL, decided TEXT, applied TEXT)`);
  db.exec(`PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS review_jobs (
      id TEXT PRIMARY KEY, stage TEXT NOT NULL, updated TEXT NOT NULL, paused INTEGER NOT NULL)`);
  function list() {
    return db
      .prepare(
        "SELECT reviews.*,stage,updated,paused FROM reviews LEFT JOIN review_jobs USING(id) WHERE status <> 'Superseded' ORDER BY reviews.rowid DESC",
      )
      .all()
      .map((row) => ({
        ...row,
        proposal: JSON.parse(row.proposal),
      }));
  }
  return {
    list,
    runs,
    record(id, stage, paused = false) {
      db.prepare('INSERT OR REPLACE INTO review_jobs VALUES(?,?,?,?)').run(
        id,
        stage,
        new Date().toISOString(),
        Number(paused),
      );
    },
    retry(id) {
      return (
        db
          .prepare(
            `UPDATE review_jobs SET stage='Queued',paused=0,updated=?
        WHERE id=? AND paused=1 AND id IN (SELECT id FROM reviews WHERE status='Approved')`,
          )
          .run(new Date().toISOString(), id).changes === 1
      );
    },
    add(proposal) {
      const id = proposalId(proposal);
      db.prepare(
        "INSERT OR IGNORE INTO reviews(id,proposal,status,created) VALUES(?,?,'Pending',?)",
      ).run(id, JSON.stringify(proposal), new Date().toISOString());
      return id;
    },
    structure(file, proposal) {
      // Retire obsolete previews, never treat them as user decisions or apply their edits.
      const id = proposal ? this.add(proposal) : '';
      db.prepare(`UPDATE reviews SET status='Superseded'
        WHERE status='Pending' AND id<>? AND json_extract(proposal,'$.file')=?
        AND coalesce(json_extract(proposal,'$.kind'),'') <> 'tirion'`).run(id, file);
      return id || 'No restructuring';
    },
    decide(id, decision) {
      if (!['Approved', 'Rejected'].includes(decision)) return false;
      return (
        db
          .prepare("UPDATE reviews SET status=?, decided=? WHERE id=? AND status='Pending'")
          .run(decision, new Date().toISOString(), id).changes === 1
      );
    },
    approved(id) {
      const row = list().find((item) => item.id === id);
      if (row?.status !== 'Approved' || proposalId(row.proposal) !== id)
        throw new Error('Exact proposal not approved');
      return row.proposal;
    },
    applied(id) {
      db.prepare(
        "UPDATE reviews SET status='Applied', applied=? WHERE id=? AND status='Approved'",
      ).run(new Date().toISOString(), id);
    },
    close() {
      db.close();
    },
  };
}

import { app } from './app.js';
import { testConnection, ensureSchema, cleanupExpiredSessions, pool } from './db/pool.js';
import { ensureBucket, migrateLegacyUploads, usingSupabase } from './lib/storage.js';
import { purgeTrashedPeople, purgeTrashedClips, purgeDeletedUsers } from './jobs/purge.js';

const PORT = process.env.PORT || 5000;
const SESSION_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000; // every 6 hours
// trash/account-deletion grace period is 30 days -- a day's slop past that
// deadline is inconsequential, so this doesn't need session-cleanup's 6h
// cadence
const PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000; // once a day

// check we can actually reach postgres, then make sure it actually has every
// table schema.sql expects, before starting the server -- way easier to
// debug than random "relation does not exist" errors on the first request
testConnection()
  .then(() => ensureSchema())
  .then(() => ensureBucket())
  .then(() => {
    app.listen(PORT, () => {
      console.log(`whispers app api running on http://localhost:${PORT}`);
      console.log(`file storage: ${usingSupabase ? 'supabase bucket' : 'local disk'}`);
    });

    // copies anything still on the old Render disk into the bucket, in the
    // background so it never delays startup (see lib/storage.js). Uses each
    // clip's recorded mime_type so video .webm files aren't stored as audio.
    if (usingSupabase && process.env.UPLOAD_DIR_PATH) {
      pool
        .query('SELECT file_path, mime_type FROM clips')
        .then((result) => {
          const mimeByFilename = {};
          for (const row of result.rows) mimeByFilename[row.file_path] = row.mime_type;
          return migrateLegacyUploads(mimeByFilename);
        })
        .catch((err) => console.error('legacy upload migration failed:', err.message));
    }

    // sweeps out expired sessions instead of letting them pile up forever
    // (see cleanupExpiredSessions' own comment in db/pool.js). errors here
    // are logged, not fatal -- a missed sweep just means a bigger table
    // until the next one runs, not a broken app.
    setInterval(() => {
      cleanupExpiredSessions().catch((err) => console.error('session cleanup failed:', err.message));
    }, SESSION_CLEANUP_INTERVAL_MS);

    // hard-deletes anything past its 30-day trash/deletion grace period --
    // see jobs/purge.js. same interval-only pattern as session cleanup
    // above (no run-at-boot), for consistency.
    setInterval(() => {
      purgeTrashedPeople().catch((err) => console.error('trash purge (people) failed:', err.message));
      purgeTrashedClips().catch((err) => console.error('trash purge (clips) failed:', err.message));
      purgeDeletedUsers().catch((err) => console.error('trash purge (users) failed:', err.message));
    }, PURGE_INTERVAL_MS);
  })
  .catch((err) => {
    console.error('startup failed. check DATABASE_URL (and SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY if set) in .env');
    console.error(err.message);
    process.exit(1);
  });

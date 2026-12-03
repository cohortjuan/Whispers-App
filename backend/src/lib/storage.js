import fs from 'fs';
import dotenv from 'dotenv';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';

// ---------------------------------------------------------------------
// Where uploaded clips and photos actually live.
//
// Two backends, picked by env vars at boot:
//
//   - Supabase Storage (SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY set):
//     files go into a PRIVATE bucket. This is what lets the Render service
//     run on the Free instance type -- Free services can't attach a
//     persistent disk, and their own filesystem is wiped on every
//     redeploy/spin-down, so the files have to live somewhere else.
//   - Local disk (neither set): the old behavior, files in UPLOAD_DIR.
//     Used for local dev and as a safe fallback.
//
// Either way the database only ever stores the bare filename (same as
// before), and files are still served through GET /uploads/<filename>
// behind requireAuth + requireFileAccess -- the bucket is private and
// never exposed to the browser directly, so family scoping is unchanged.
// ---------------------------------------------------------------------

// module-level env reads below run before app.js's own dotenv.config() (ES
// module imports evaluate first), so load .env here too, same as db/pool.js
dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// the old disk location. In Supabase mode this is only read once, by
// migrateLegacyUploads() below, to copy files that predate the switch.
export const UPLOAD_DIR = process.env.UPLOAD_DIR_PATH || path.join(__dirname, '..', '..', 'uploads');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const BUCKET = process.env.SUPABASE_BUCKET || 'whispers-uploads';

export const usingSupabase = Boolean(SUPABASE_URL && SUPABASE_KEY);

// where multer writes incoming files. In Supabase mode that's just a temp
// staging folder -- saveUpload() pushes the file to the bucket and then
// deletes the local copy.
export const STAGING_DIR = usingSupabase ? path.join(os.tmpdir(), 'whispers-staging') : UPLOAD_DIR;

if (!fs.existsSync(STAGING_DIR)) {
  fs.mkdirSync(STAGING_DIR, { recursive: true });
}

// works with both key styles Supabase hands out: the legacy service_role
// JWT (goes in Authorization too) and the newer sb_secret_ keys (apikey
// header only -- they aren't JWTs, so sending them as a Bearer token fails)
function authHeaders() {
  const headers = { apikey: SUPABASE_KEY };
  if (SUPABASE_KEY.startsWith('eyJ')) headers.Authorization = `Bearer ${SUPABASE_KEY}`;
  return headers;
}

// filenames are generated server-side (see middleware/upload.js), but
// basename() anyway so nothing with a path in it can ever reach a URL or
// a disk path
function safeName(filename) {
  return path.basename(String(filename));
}

function objectUrl(filename) {
  return `${SUPABASE_URL}/storage/v1/object/${BUCKET}/${encodeURIComponent(safeName(filename))}`;
}

// only bare filenames are our files -- photo_url can also be an external
// link someone typed in, which is never ours to fetch or delete
export function isOwnUploadedFile(value) {
  return Boolean(value) && !/^https?:\/\//i.test(value);
}

// Creates the private bucket if it isn't there yet. Safe to run on every
// boot: "already exists" counts as success.
export async function ensureBucket() {
  if (!usingSupabase) return;
  const res = await fetch(`${SUPABASE_URL}/storage/v1/bucket`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: BUCKET, name: BUCKET, public: false }),
  });
  if (res.ok) {
    console.log(`created private storage bucket "${BUCKET}"`);
    return;
  }
  const text = await res.text();
  if (res.status === 409 || /already exists/i.test(text)) return;
  throw new Error(`could not create storage bucket "${BUCKET}" (${res.status}): ${text.slice(0, 200)}`);
}

async function uploadObject(localPath, filename, contentType) {
  const { size } = fs.statSync(localPath);
  const res = await fetch(objectUrl(filename), {
    method: 'POST',
    headers: {
      ...authHeaders(),
      'Content-Type': contentType || 'application/octet-stream',
      'Content-Length': String(size),
      'x-upsert': 'false',
    },
    body: Readable.toWeb(fs.createReadStream(localPath)),
    duplex: 'half',
  });
  if (res.ok) return 'uploaded';
  const text = await res.text();
  if (res.status === 409 || /already exists|duplicate/i.test(text)) return 'exists';
  const err = new Error(`storage upload failed (${res.status}): ${text.slice(0, 200)}`);
  // Supabase's per-file size cap (50MB on the free plan) comes back as a
  // 413 -- that's the uploader's problem to fix, not a server failure
  if (res.status === 413 || /maximum allowed size|too large/i.test(text)) {
    err.status = 413;
    err.message = 'that file is too large to store. please upload a smaller file';
  }
  throw err;
}

// Called by a route once multer has written req.file and every check has
// passed. In disk mode the file is already where it belongs. In Supabase
// mode it's pushed to the bucket and the temp copy is removed either way.
export async function saveUpload(file) {
  if (!usingSupabase) return;
  try {
    await uploadObject(file.path, file.filename, file.mimetype);
  } finally {
    await fs.promises.unlink(file.path).catch(() => {});
  }
}

// throw away a staged file that never made it into the db (validation
// failed etc). Same in both modes -- it's still only on local disk.
export function discardStaged(file) {
  if (file?.path) fs.unlink(file.path, () => {});
}

// best effort, never throws -- same fire-and-forget behavior the old
// fs.unlink(..., () => {}) calls had
export function removeFile(filename) {
  if (!isOwnUploadedFile(filename)) return;
  if (!usingSupabase) {
    fs.unlink(path.join(UPLOAD_DIR, safeName(filename)), () => {});
    return;
  }
  fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}`, {
    method: 'DELETE',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ prefixes: [safeName(filename)] }),
  })
    .then((res) => {
      if (!res.ok) console.error(`storage delete failed for ${safeName(filename)}: ${res.status}`);
    })
    .catch((err) => console.error(`storage delete failed for ${safeName(filename)}:`, err.message));
}

// Readable stream of a stored file, or null if it doesn't exist. Used by
// the per-person zip export.
export async function openReadStream(filename) {
  if (!usingSupabase) {
    const full = path.join(UPLOAD_DIR, safeName(filename));
    if (!fs.existsSync(full)) return null;
    return fs.createReadStream(full);
  }
  const res = await fetch(objectUrl(filename), { headers: authHeaders() });
  if (res.status === 404 || res.status === 400) return null;
  if (!res.ok) throw new Error(`storage download failed (${res.status})`);
  return Readable.fromWeb(res.body);
}

// Express handler for GET /uploads/<filename>, mounted after requireAuth +
// requireFileAccess. Forwards the browser's Range header so scrubbing
// through audio/video still works the way express.static did before.
export async function serveUpload(req, res, next) {
  try {
    const filename = safeName(decodeURIComponent(req.path.replace(/^\/+/, '')));

    if (!usingSupabase) {
      return res.sendFile(path.join(UPLOAD_DIR, filename), (err) => {
        if (err && !res.headersSent) res.status(404).json({ error: 'file not found' });
      });
    }

    const headers = authHeaders();
    if (req.headers.range) headers.Range = req.headers.range;
    const upstream = await fetch(objectUrl(filename), { headers });

    if (upstream.status === 404 || upstream.status === 400) {
      return res.status(404).json({ error: 'file not found' });
    }
    if (!upstream.ok) {
      throw new Error(`storage download failed (${upstream.status})`);
    }

    res.status(upstream.status);
    for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
      const value = upstream.headers.get(name);
      if (value) res.setHeader(name, value);
    }
    // family-private content: let the browser cache it, but never a shared cache
    res.setHeader('Cache-Control', 'private, max-age=3600');

    const body = Readable.fromWeb(upstream.body);
    body.on('error', (err) => {
      console.error('storage stream failed mid-response:', err.message);
      res.destroy();
    });
    req.on('close', () => body.destroy());
    body.pipe(res);
  } catch (err) {
    next(err);
  }
}

// One-time copy of files from the old Render persistent disk into the
// bucket. Runs at boot in Supabase mode if UPLOAD_DIR_PATH points at a
// folder that exists (i.e. the disk is still attached). Existing objects
// are skipped, so re-running it is harmless. Local files are left alone --
// the disk stays as a backup until it's removed by hand.
export async function migrateLegacyUploads(mimeByFilename = {}) {
  if (!usingSupabase || !process.env.UPLOAD_DIR_PATH) return;
  if (!fs.existsSync(UPLOAD_DIR)) return;

  const names = fs
    .readdirSync(UPLOAD_DIR, { withFileTypes: true })
    .filter((d) => d.isFile() && !d.name.startsWith('.'))
    .map((d) => d.name);
  if (names.length === 0) return;

  let uploaded = 0;
  let skipped = 0;
  const failed = [];
  for (const name of names) {
    try {
      const contentType = mimeByFilename[name] || guessContentType(name);
      const result = await uploadObject(path.join(UPLOAD_DIR, name), name, contentType);
      if (result === 'uploaded') uploaded++;
      else skipped++;
    } catch (err) {
      failed.push(`${name}: ${err.message}`);
    }
  }
  console.log(
    `legacy upload migration: ${uploaded} copied, ${skipped} already in bucket, ${failed.length} failed (of ${names.length})`
  );
  for (const line of failed) console.error(`  migration failed -> ${line}`);
}

const CONTENT_TYPES = {
  '.webm': 'audio/webm',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

function guessContentType(name) {
  return CONTENT_TYPES[path.extname(name).toLowerCase()] || 'application/octet-stream';
}

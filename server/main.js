import fs from 'node:fs';
import path from 'node:path';
import { start } from './app.js';

const dataDir = path.resolve(process.env.DATA_DIR || 'data');
const uploadsDir = path.resolve(process.env.UPLOADS_DIR || 'uploads');
const port = Number(process.env.PORT) || 5477;

/**
 * Give our own files to uid:gid. Checked on every start, because restoring a
 * backup as root leaves root-owned files inside correctly owned folders. Other
 * files are left alone in case a folder is an existing share.
 */
function takeOwnership(uid, gid) {
  const fix = (p) => {
    const st = fs.lstatSync(p);
    if (st.uid !== uid || st.gid !== gid) fs.lchownSync(p, uid, gid);
    return st;
  };
  const fixTree = (p) => {
    if (fix(p).isDirectory()) for (const f of fs.readdirSync(p)) fixTree(path.join(p, f));
  };
  fix(dataDir);
  for (const f of fs.readdirSync(dataDir)) if (f.startsWith('kisschat.db')) fix(path.join(dataDir, f));
  if (fs.existsSync(path.join(dataDir, 'backups'))) fixTree(path.join(dataDir, 'backups'));
  fix(uploadsDir);
  for (const f of ['avatars', 'files']) if (fs.existsSync(path.join(uploadsDir, f))) fixTree(path.join(uploadsDir, f));
}

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(uploadsDir, { recursive: true });

// The container starts as root so it can fix ownership of freshly created bind
// mounts, then drops to an unprivileged user (Unraid's nobody:users by default).
if (process.env.RUN_AS && process.getuid?.() === 0) {
  const [uid, gid] = process.env.RUN_AS.split(':').map(Number);
  try {
    takeOwnership(uid, gid);
    process.setgroups([gid]);
    process.setgid(gid);
    process.setuid(uid);
  } catch (err) {
    console.warn(`Could not switch to user ${uid}:${gid} (${err.message}); continuing as the current user.`);
  }
}

const app = await start({ dataDir, uploadsDir, port });
console.log(`KissChat is listening on port ${app.port}`);
console.log(`  database: ${dataDir}\n  uploads:  ${uploadsDir}`);

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => app.close().then(() => process.exit(0)));

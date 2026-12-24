import fs from 'node:fs';
import path from 'node:path';
import { start } from './app.js';

const dataDir = path.resolve(process.env.DATA_DIR || 'data');
const uploadsDir = path.resolve(process.env.UPLOADS_DIR || 'uploads');
const port = Number(process.env.PORT) || 5477;

/** Give `p` (and its contents, if the top level is wrong) to uid:gid. */
function takeOwnership(p, uid, gid) {
  const st = fs.lstatSync(p);
  if (st.uid === uid && st.gid === gid) return;
  if (st.isDirectory()) for (const f of fs.readdirSync(p)) takeOwnership(path.join(p, f), uid, gid);
  fs.lchownSync(p, uid, gid);
}

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(uploadsDir, { recursive: true });

// The container starts as root so it can fix ownership of freshly created bind
// mounts, then drops to an unprivileged user (Unraid's nobody:users by default).
if (process.env.RUN_AS && process.getuid?.() === 0) {
  const [uid, gid] = process.env.RUN_AS.split(':').map(Number);
  try {
    takeOwnership(dataDir, uid, gid);
    takeOwnership(uploadsDir, uid, gid);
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

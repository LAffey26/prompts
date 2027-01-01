import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const log = (...args) => console.info('[icloud-sync]', ...args);

function getUserDataRoot() {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'LearnHarness');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'LearnHarness');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'LearnHarness');
}

export function findICloudSyncDir() {
  if (process.env.LEARNHARNESS_ICLOUD_SYNC_DIR) {
    return path.resolve(process.env.LEARNHARNESS_ICLOUD_SYNC_DIR);
  }
  const candidates = process.platform === 'darwin'
    ? [path.join(os.homedir(), 'Library', 'Mobile Documents', 'com~apple~CloudDocs')]
    : process.platform === 'win32'
      ? [
          'C:\\icloud drive\\iCloudDrive',
          path.join(os.homedir(), 'iCloudDrive'),
          path.join(os.homedir(), 'iCloud Drive'),
        ]
      : [];

  for (const root of candidates) {
    if (fs.existsSync(root)) {
      return path.join(root, 'LearnHarness-Sync');
    }
  }
  return null;
}

function listFilesRecursive(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name.endsWith('.tmp') || entry.name.endsWith('.icloud')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, base));
    } else if (entry.isFile()) {
      out.push({ full, rel: path.relative(base, full) });
    }
  }
  return out;
}

function safeStatMtime(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

function maxMtimeInDir(dir) {
  let max = 0;
  for (const { full } of listFilesRecursive(dir)) {
    const m = safeStatMtime(full);
    if (m > max) max = m;
  }
  return max;
}

function copyFileAtomic(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.${process.pid}.${Date.now()}.tmp`;
  fs.copyFileSync(src, tmp);
  try {
    const st = fs.statSync(src);
    fs.utimesSync(tmp, st.atime, st.mtime);
  } catch {}
  fs.renameSync(tmp, dst);
}

function filesDiffer(a, b) {
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    if (sa.size !== sb.size) return true;
    return !fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return true;
  }
}

function backupLocalFile(localRoot, backupRoot, relPath) {
  const src = path.join(localRoot, relPath);
  if (!fs.existsSync(src)) return;
  const dst = path.join(backupRoot, relPath);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

// Per-file bidirectional sync for independent JSON files (e.g. chats/*)
function syncDirByFile(localDir, cloudDir, localRoot, backupRoot, relPrefix) {
  let pulled = 0, pushed = 0;
  const localFiles = new Map(listFilesRecursive(localDir).map(f => [f.rel, f.full]));
  const cloudFiles = new Map(listFilesRecursive(cloudDir).map(f => [f.rel, f.full]));
  const allRels = new Set([...localFiles.keys(), ...cloudFiles.keys()]);

  for (const rel of allRels) {
    const lPath = path.join(localDir, rel);
    const cPath = path.join(cloudDir, rel);
    const lMtime = safeStatMtime(lPath);
    const cMtime = safeStatMtime(cPath);

    if (cMtime > 0 && lMtime === 0) {
      copyFileAtomic(cPath, lPath);
      pulled++;
    } else if (lMtime > 0 && cMtime === 0) {
      copyFileAtomic(lPath, cPath);
      pushed++;
    } else if (cMtime > lMtime + 1500 && filesDiffer(lPath, cPath)) {
      backupLocalFile(localRoot, backupRoot, path.join(relPrefix, rel));
      copyFileAtomic(cPath, lPath);
      pulled++;
    } else if (lMtime > cMtime + 1500 && filesDiffer(lPath, cPath)) {
      copyFileAtomic(lPath, cPath);
      pushed++;
    }
  }
  return { pulled, pushed };
}

// Whole-directory snapshot sync for tightly coupled ledgers (graph/*)
function syncDirAsSnapshot(localDir, cloudDir, localRoot, backupRoot, relPrefix) {
  const localMax = maxMtimeInDir(localDir);
  const cloudMax = maxMtimeInDir(cloudDir);
  let pulled = 0, pushed = 0;

  if (cloudMax > localMax + 1500 && cloudMax > 0) {
    for (const { rel, full } of listFilesRecursive(cloudDir)) {
      const dst = path.join(localDir, rel);
      if (filesDiffer(full, dst)) {
        backupLocalFile(localRoot, backupRoot, path.join(relPrefix, rel));
        copyFileAtomic(full, dst);
        pulled++;
      }
    }
  } else if (localMax > cloudMax + 1500 && localMax > 0) {
    for (const { rel, full } of listFilesRecursive(localDir)) {
      const dst = path.join(cloudDir, rel);
      if (filesDiffer(full, dst)) {
        copyFileAtomic(full, dst);
        pushed++;
      }
    }
  }
  return { pulled, pushed };
}

function pushLocalToCloud(localDataDir, cloudDir) {
  let pushed = 0;
  // 1. Chats
  for (const { rel, full } of listFilesRecursive(path.join(localDataDir, 'chats'))) {
    const dst = path.join(cloudDir, 'chats', rel);
    if (safeStatMtime(full) > safeStatMtime(dst) + 500 && filesDiffer(full, dst)) {
      copyFileAtomic(full, dst);
      pushed++;
    }
  }
  // 2. Graph
  for (const { rel, full } of listFilesRecursive(path.join(localDataDir, 'graph'))) {
    const dst = path.join(cloudDir, 'graph', rel);
    if (safeStatMtime(full) > safeStatMtime(dst) + 500 && filesDiffer(full, dst)) {
      copyFileAtomic(full, dst);
      pushed++;
    }
  }
  // 3. settings.json
  const localSettings = path.join(localDataDir, 'settings.json');
  const cloudSettings = path.join(cloudDir, 'settings.json');
  if (fs.existsSync(localSettings) && safeStatMtime(localSettings) > safeStatMtime(cloudSettings) + 500 && filesDiffer(localSettings, cloudSettings)) {
    copyFileAtomic(localSettings, cloudSettings);
    pushed++;
  }
  // 4. Bundled plugins dist (portable code only)
  for (const pluginId of ['anki-sync', 'icloud-sync']) {
    const localDist = path.join(localDataDir, 'plugins', pluginId, 'dist');
    const cloudDist = path.join(cloudDir, 'plugins', pluginId, 'dist');
    for (const { rel, full } of listFilesRecursive(localDist)) {
      const dst = path.join(cloudDist, rel);
      if (safeStatMtime(full) > safeStatMtime(dst) + 500 && filesDiffer(full, dst)) {
        copyFileAtomic(full, dst);
        pushed++;
      }
    }
  }
  if (pushed > 0) {
    try {
      fs.writeFileSync(
        path.join(cloudDir, 'sync-meta.json'),
        JSON.stringify({ lastPushAt: new Date().toISOString(), host: os.hostname(), platform: process.platform }, null, 2) + '\n',
        'utf8'
      );
    } catch {}
    log(`pushed ${pushed} file(s) to iCloud`);
  }
  return pushed;
}

export async function setupICloudSync(options = {}) {
  const userDataRoot = options.userDataRoot || getUserDataRoot();
  const localDataDir = options.localDataDir || path.join(userDataRoot, 'data');
  const cloudDir = options.cloudDir || findICloudSyncDir();

  if (!cloudDir) {
    log('iCloud Drive folder not found; skipping sync.');
    return { active: false };
  }

  fs.mkdirSync(localDataDir, { recursive: true });
  fs.mkdirSync(cloudDir, { recursive: true });
  const backupRoot = path.join(userDataRoot, 'icloud-pull-backup');

  // Startup sync (runs BEFORE LearnHarness Next.js server opens chats/graph)
  const chatsRes = syncDirByFile(
    path.join(localDataDir, 'chats'),
    path.join(cloudDir, 'chats'),
    localDataDir, backupRoot, 'chats'
  );
  const graphRes = syncDirAsSnapshot(
    path.join(localDataDir, 'graph'),
    path.join(cloudDir, 'graph'),
    localDataDir, backupRoot, 'graph'
  );
  const ankiRes = syncDirByFile(
    path.join(localDataDir, 'plugins', 'anki-sync', 'dist'),
    path.join(cloudDir, 'plugins', 'anki-sync', 'dist'),
    localDataDir, backupRoot, path.join('plugins', 'anki-sync', 'dist')
  );
  const icloudPluginRes = syncDirByFile(
    path.join(localDataDir, 'plugins', 'icloud-sync', 'dist'),
    path.join(cloudDir, 'plugins', 'icloud-sync', 'dist'),
    localDataDir, backupRoot, path.join('plugins', 'icloud-sync', 'dist')
  );

  // Sync settings.json
  let settingsPulled = 0, settingsPushed = 0;
  const lSet = path.join(localDataDir, 'settings.json');
  const cSet = path.join(cloudDir, 'settings.json');
  const lSetM = safeStatMtime(lSet), cSetM = safeStatMtime(cSet);
  if (cSetM > lSetM + 1500 && filesDiffer(lSet, cSet)) {
    backupLocalFile(localDataDir, backupRoot, 'settings.json');
    copyFileAtomic(cSet, lSet);
    settingsPulled = 1;
  } else if (lSetM > cSetM + 1500 && filesDiffer(lSet, cSet)) {
    copyFileAtomic(lSet, cSet);
    settingsPushed = 1;
  }

  const totalPulled = chatsRes.pulled + graphRes.pulled + ankiRes.pulled + icloudPluginRes.pulled + settingsPulled;
  const totalPushed = chatsRes.pushed + graphRes.pushed + ankiRes.pushed + icloudPluginRes.pushed + settingsPushed;
  log(`startup sync complete (${cloudDir}): pulled=${totalPulled}, pushed=${totalPushed}`);

  if (options.watch === false) {
    return { active: true, cloudDir, pulled: totalPulled, pushed: totalPushed };
  }

  // Background debounced one-way push (local -> iCloud) while LearnHarness runs
  let timer = null;
  const schedulePush = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      try { pushLocalToCloud(localDataDir, cloudDir); } catch (e) { log('push error:', e?.message || e); }
    }, 4000);
    if (timer.unref) timer.unref();
  };

  const watchers = [];
  for (const sub of ['chats', 'graph']) {
    const dir = path.join(localDataDir, sub);
    fs.mkdirSync(dir, { recursive: true });
    try {
      const w = fs.watch(dir, { persistent: false }, schedulePush);
      w.on('error', () => {});
      watchers.push(w);
    } catch {}
  }

  const flushOnExit = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    for (const w of watchers) { try { w.close(); } catch {} }
    try { pushLocalToCloud(localDataDir, cloudDir); } catch {}
  };

  process.once('beforeExit', flushOnExit);
  process.once('SIGINT', () => { flushOnExit(); process.exit(0); });
  process.once('SIGTERM', () => { flushOnExit(); process.exit(0); });

  return { active: true, cloudDir, pulled: totalPulled, pushed: totalPushed, flush: flushOnExit };
}

"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function findICloudSyncDir() {
  if (process.env.LEARNHARNESS_ICLOUD_SYNC_DIR) {
    return path.resolve(process.env.LEARNHARNESS_ICLOUD_SYNC_DIR);
  }
  const candidates = process.platform === "darwin"
    ? [path.join(os.homedir(), "Library", "Mobile Documents", "com~apple~CloudDocs")]
    : process.platform === "win32"
      ? [
          "C:\\icloud drive\\iCloudDrive",
          path.join(os.homedir(), "iCloudDrive"),
          path.join(os.homedir(), "iCloud Drive"),
        ]
      : [];
  for (const root of candidates) {
    if (fs.existsSync(root)) return path.join(root, "LearnHarness-Sync");
  }
  return null;
}

function listFilesRecursive(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name.endsWith(".tmp") || entry.name.endsWith(".icloud")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, base));
    else if (entry.isFile()) out.push({ full, rel: path.relative(base, full) });
  }
  return out;
}

function safeMtime(p) {
  try { return fs.statSync(p).mtimeMs; } catch { return 0; }
}

function filesDiffer(a, b) {
  try {
    const sa = fs.statSync(a), sb = fs.statSync(b);
    if (sa.size !== sb.size) return true;
    return !fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return true;
  }
}

function copyAtomic(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.${process.pid}.${Date.now()}.tmp`;
  fs.copyFileSync(src, tmp);
  try {
    const st = fs.statSync(src);
    fs.utimesSync(tmp, st.atime, st.mtime);
  } catch {}
  fs.renameSync(tmp, dst);
}

function readMeta(cloudDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(cloudDir, "sync-meta.json"), "utf8"));
  } catch {
    return null;
  }
}

exports.activate = ctx => {
  const localDataDir = ctx.learning.directory;
  const userDataRoot = path.dirname(localDataDir);
  const backupRoot = path.join(userDataRoot, "icloud-pull-backup");

  function getStatus() {
    const cloudDir = findICloudSyncDir();
    const localChats = listFilesRecursive(path.join(localDataDir, "chats")).length;
    const localGraph = listFilesRecursive(path.join(localDataDir, "graph")).length;
    if (!cloudDir) {
      return { found: false, cloudDir: null, localChats, localGraph, cloudChats: 0, cloudGraph: 0, meta: null };
    }
    const cloudChats = listFilesRecursive(path.join(cloudDir, "chats")).length;
    const cloudGraph = listFilesRecursive(path.join(cloudDir, "graph")).length;
    return {
      found: true,
      cloudDir,
      localChats,
      localGraph,
      cloudChats,
      cloudGraph,
      meta: readMeta(cloudDir),
    };
  }

  function pushToCloud() {
    const cloudDir = findICloudSyncDir();
    if (!cloudDir) throw new Error("Папка iCloud Drive не найдена.");
    fs.mkdirSync(cloudDir, { recursive: true });

    let pushed = 0;
    const syncSubdir = relSub => {
      for (const { rel, full } of listFilesRecursive(path.join(localDataDir, relSub))) {
        const dst = path.join(cloudDir, relSub, rel);
        if (filesDiffer(full, dst)) {
          copyAtomic(full, dst);
          pushed++;
        }
      }
    };

    syncSubdir("chats");
    syncSubdir("graph");
    syncSubdir(path.join("plugins", "anki-sync", "dist"));
    syncSubdir(path.join("plugins", "icloud-sync", "dist"));

    const lSet = path.join(localDataDir, "settings.json");
    const cSet = path.join(cloudDir, "settings.json");
    if (fs.existsSync(lSet) && filesDiffer(lSet, cSet)) {
      copyAtomic(lSet, cSet);
      pushed++;
    }

    const meta = { lastPushAt: new Date().toISOString(), host: os.hostname(), platform: process.platform };
    fs.writeFileSync(path.join(cloudDir, "sync-meta.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");
    return { pushed, status: getStatus() };
  }

  function pullFromCloud() {
    const cloudDir = findICloudSyncDir();
    if (!cloudDir || !fs.existsSync(cloudDir)) throw new Error("Папка iCloud Drive / LearnHarness-Sync не найдена.");

    let pulled = 0;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const snapBackup = path.join(backupRoot, `manual-${stamp}`);

    const pullSubdir = relSub => {
      for (const { rel, full } of listFilesRecursive(path.join(cloudDir, relSub))) {
        const dst = path.join(localDataDir, relSub, rel);
        if (filesDiffer(full, dst)) {
          if (fs.existsSync(dst)) {
            const bak = path.join(snapBackup, relSub, rel);
            fs.mkdirSync(path.dirname(bak), { recursive: true });
            fs.copyFileSync(dst, bak);
          }
          copyAtomic(full, dst);
          pulled++;
        }
      }
    };

    pullSubdir("chats");
    pullSubdir("graph");
    pullSubdir(path.join("plugins", "anki-sync", "dist"));

    const cSet = path.join(cloudDir, "settings.json");
    const lSet = path.join(localDataDir, "settings.json");
    if (fs.existsSync(cSet) && filesDiffer(cSet, lSet)) {
      if (fs.existsSync(lSet)) {
        fs.mkdirSync(snapBackup, { recursive: true });
        fs.copyFileSync(lSet, path.join(snapBackup, "settings.json"));
      }
      copyAtomic(cSet, lSet);
      pulled++;
    }

    return {
      pulled,
      backedUp: pulled > 0,
      backupDir: pulled > 0 ? snapBackup : null,
      status: getStatus(),
    };
  }

  ctx.handle("status", () => getStatus());
  ctx.handle("push", () => pushToCloud());
  ctx.handle("pull", () => pullFromCloud());
};

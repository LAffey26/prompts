import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline/promises';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const payloadDir = path.join(__dirname, 'payload');
const backupsRoot = path.join(__dirname, 'backups');

const args = process.argv.slice(2);
const hasFlag = flag => args.includes(flag);
const getArg = name => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length && !args[i + 1].startsWith('--') ? args[i + 1] : null;
};

function detectDefaultTarget() {
  if (process.platform === 'win32') {
    return path.join(
      process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
      'Programs', 'learnharness', 'resources', 'server', 'standalone'
    );
  }
  if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/LearnHarness.app/Contents/Resources/server/standalone',
      path.join(os.homedir(), 'Applications', 'LearnHarness.app', 'Contents', 'Resources', 'server', 'standalone'),
    ];
    for (const c of candidates) {
      if (fs.existsSync(path.join(c, 'server.js'))) return c;
    }
    return candidates[0];
  }
  return path.join(os.homedir(), '.local', 'share', 'learnharness', 'resources', 'server', 'standalone');
}

const targetRoot = path.resolve(getArg('--target') || detectDefaultTarget());
const dryRun = hasFlag('--dry-run');
const bundledPlugins = ['anki-sync', 'icloud-sync'];

function getUserPluginsDir() {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'LearnHarness', 'data', 'plugins');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'LearnHarness', 'data', 'plugins');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'LearnHarness', 'data', 'plugins');
}

function listFilesInDir(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isFile())
    .map(e => e.name);
}

function detectVersion(root) {
  try {
    const s = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
    return s.match(/"LH_VERSION":"([^"]+)"/)?.[1] || 'unknown';
  } catch {
    return 'unknown';
  }
}

function listJsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(f => f.endsWith('.js'))
    .map(f => path.join(dir, f));
}

function readTextSafe(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

// Inject both iCloud Sync (runs first, before server reads chats/graph) and Codex CLI into server.js
function patchServerJs(content) {
  let updated = content;
  const anchor = 'startServer({';
  if (!updated.includes(anchor)) {
    return { changed: false, error: 'Не найден маркер startServer({ в server.js' };
  }

  if (!updated.includes('lh-icloud-sync.mjs')) {
    const idx = updated.includes('process.lhCodex')
      ? updated.indexOf('try { process.lhCodex')
      : updated.indexOf(anchor);
    const syncInject = "try { await (await import('./lh-icloud-sync.mjs')).setupICloudSync(); } catch { console.warn('[icloud-sync] initialization failed'); }\n";
    updated = updated.slice(0, idx) + syncInject + updated.slice(idx);
  }

  if (!updated.includes('process.lhCodex')) {
    const idx = updated.indexOf(anchor);
    const codexInject = "try { process.lhCodex = await (await import('./lh-codex.mjs')).setup(__dirname); } catch { console.warn('[codex-cli] initialization failed'); }\n";
    updated = updated.slice(0, idx) + codexInject + updated.slice(idx);
  }

  return { changed: updated !== content, content: updated };
}

function patchProviderSource(content) {
  if (content.includes('process.lhCodex?.sync')) return { changed: false, already: true, content };
  const re = /configureProviderSource\)\(\{isCustom:(\w+)=>\1===([\w.$]+),sync\((\w+)\)\{/g;
  if (!re.test(content)) return { changed: false, matched: false, content };
  const createProviderVar = content.match(/([\w$]+)\.createProvider\b/)?.[1] || 'n';
  re.lastIndex = 0;
  const updated = content.replace(
    re,
    `configureProviderSource)({isCustom:$1=>$1==="codex-cli"||$1===$2,sync($3){process.lhCodex?.sync($3,${createProviderVar}.createProvider);`
  );
  return { changed: updated !== content, matched: true, content: updated };
}

function patchKeyPresent(content) {
  if (content.includes('{id:"codex-cli",envVar:"",keyPresent:!!process.lhCodex?.enabled()}')) {
    return { changed: false, already: true, content };
  }
  const re = /\.concat\(\[\{id:"chatgpt",envVar:"",keyPresent:/g;
  if (!re.test(content)) return { changed: false, matched: false, content };
  re.lastIndex = 0;
  const updated = content.replace(
    re,
    '.concat([{id:"codex-cli",envVar:"",keyPresent:!!process.lhCodex?.enabled()},{id:"chatgpt",envVar:"",keyPresent:'
  );
  return { changed: updated !== content, matched: true, content: updated };
}

function patchApiModels(content) {
  if (content.includes('x-learnharness-codex-cli')) return { changed: false, already: true, content };
  const re = /async function (\w+)\(\)\{let (\w+);try\{\2=await \(0,([\w$.]+)\)\(\)\}catch\{return Response\.json\(\{error:"Model catalog refresh failed"\},\{status:502,headers:(\w+)\}\)\}/;
  const m = content.match(re);
  if (!m) return { changed: false, matched: false, content };
  const [full, fnName, varName, refreshCall, headersVar] = m;
  const replacement =
    `async function ${fnName}(request){const action=request.headers.get("x-learnharness-codex-cli");` +
    `if(action!==null){const host=request.headers.get("host"),origin=request.headers.get("origin");` +
    `if(!host||!/^127\\.0\\.0\\.1:\\d+$|^localhost:\\d+$/.test(host)||origin!=="http://"+host||request.headers.get("sec-fetch-site")==="cross-site"||!["status","enable","disable","refresh"].includes(action))` +
    `return new Response(null,{status:403});return Response.json(await process.lhCodex.status(action),{headers:${headersVar}})}` +
    `let ${varName};try{${varName}=await (0,${refreshCall})()}catch{return Response.json({error:"Model catalog refresh failed"},{status:502,headers:${headersVar}})}`;
  return { changed: true, matched: true, content: content.replace(full, replacement) };
}

function patchUiChunk(content) {
  let updated = content;
  let billingPatched = updated.includes('provider==="codex-cli"') && updated.includes('CLI billing');
  let settingsPatched = updated.includes('function LocalCodexCLI()') && updated.includes('(LocalCodexCLI,{})');

  if (billingPatched && settingsPatched) {
    return { changed: false, already: true, content };
  }

  let matchedAny = false;

  if (!billingPatched && updated.includes('Billing is determined by your external CLI configuration')) {
    matchedAny = true;
    updated = updated.replace(
      /(\w+)\.provider===([\w.$]+)\|\|\1\.provider===([\w.$]+)\?"Billing is determined by your external CLI configuration/g,
      '$1.provider==="codex-cli"||$1.provider===$2||$1.provider===$3?"Billing is determined by your external CLI configuration'
    );
    updated = updated.replace(
      /(\w+)\.provider===([\w.$]+)\|\|\1\.provider===([\w.$]+)\?"CLI billing"/g,
      '$1.provider==="codex-cli"||$1.provider===$2||$1.provider===$3?"CLI billing"'
    );
  }

  if (!settingsPatched && updated.includes('testid:"group-external-cli"')) {
    matchedAny = true;
    const mountRe = /\(0,([\w$]+)\.jsxs\)\(([\w$.]+),\{label:"External CLI",testid:"group-external-cli",children:\[/;
    const mountMatch = updated.match(mountRe);
    if (!mountMatch) {
      return { changed: false, matched: true, error: 'Не удалось разобрать группу External CLI в UI-чанке' };
    }
    const jsxMod = mountMatch[1];

    const agIdx = updated.indexOf('/api/settings/antigravity');
    const slice = agIdx > 0 ? updated.slice(Math.max(0, agIdx - 1200), Math.min(updated.length, agIdx + 2500)) : updated;
    const reactMod = slice.match(/\(0,([\w$]+)\.useState\)/)?.[1] || 'en';
    const busCall = slice.match(/\(0,([\w$.]+)\)\(\w+=>\{"antigravity"===/)?.[1];
    const busMod = busCall ? busCall.split('.')[0] : 'eo';
    const busNotify = updated.match(new RegExp(`\\(0,${busMod}\\.(\\w+)\\)\\("models"\\)`))?.[1] || 'y';
    const toggleComp = slice.match(/\.jsx\)\(([\w$.]+),\{label:"Antigravity"/)?.[1] || `${mountMatch[2].split('.')[0]}.z`;
    const btnComp = slice.match(/\.jsx\)\(([\w$.]+),\{type:"button",size:"xs",variant:"outline"/)?.[1] || 'eM.f';

    const componentCode = `
function LocalCodexCLI() {
  const [state,set] = ${reactMod}.useState(null), [busy,wait] = ${reactMod}.useState(false);
  const check = async action => {
    wait(true);
    try {
      const res = await fetch('/api/models',{method:'POST', cache:'no-store',
        headers:{'x-learnharness-codex-cli':action}});
      if (!res.ok) throw Error();
      const data = await res.json();
      if (typeof data.enabled!=='boolean') throw Error();
      set(data);
      if (action!=='status') (0,${busMod}.${busNotify})('models');
    } catch { set(prev=>({...prev,error:'Could not check Codex CLI. Restart LearnHarness and try again.'})); }
    finally { wait(false); }
  };
  ${reactMod}.useEffect(()=>{check('status')},[]);
  return (0,${jsxMod}.jsxs)('div',{className:'space-y-2','data-testid':'codex-cli-installation',children:[
    (0,${jsxMod}.jsxs)('div',{className:'flex items-center gap-3',children:[
      (0,${jsxMod}.jsx)('span',{className:'font-prose text-(length:--lh-prose-size) text-foreground',children:'Codex CLI'}),
      (0,${jsxMod}.jsx)(${toggleComp},{label:'Codex CLI',checked:!!state?.enabled,disabled:busy||!state,onChange:x=>check(x?'enable':'disable')})]}),
    state?.error&&(0,${jsxMod}.jsx)('p',{role:'alert',className:'text-xs text-error',children:state.error}),
    state?.enabled&&(0,${jsxMod}.jsxs)(${jsxMod}.Fragment,{children:[
      (0,${jsxMod}.jsxs)('div',{className:'flex flex-wrap items-center gap-3',children:[
        (0,${jsxMod}.jsx)('span',{role:'status',className:'font-mono text-xs text-muted-foreground',children:busy?'Checking…':state.installed?(state.connected?'Connected · '+state.count+' models':state.count+' cached models · Connects on demand'):'Codex CLI not found'}),
        (0,${jsxMod}.jsx)(${btnComp},{type:'button',size:'xs',variant:'outline',disabled:busy,onClick:()=>check('refresh'),children:'Check again'})]}),
      (0,${jsxMod}.jsx)('p',{className:'text-xs text-muted-foreground',children:'Uses your ChatGPT sign-in in Codex CLI. Select a model and reasoning level in Models or in chat.'}),
      (0,${jsxMod}.jsx)('p',{className:'text-xs text-muted-foreground',children:'Connects to your local Codex app server. Chat context and attachments are sent to Codex. Your plan limits apply.'})
    ]})
  ]});
}
`;
    const insertBefore = updated.lastIndexOf('function ', agIdx > 0 ? agIdx : mountMatch.index);
    if (insertBefore > 0) {
      updated = updated.slice(0, insertBefore) + componentCode + updated.slice(insertBefore);
    } else {
      updated = componentCode + updated;
    }
    updated = updated.replace(mountRe, `$&(0,${jsxMod}.jsx)(LocalCodexCLI,{}),`);
  }

  return { changed: updated !== content, matched: matchedAny, content: updated };
}

function inspectStatus(root) {
  const version = detectVersion(root);
  const serverJsPath = path.join(root, 'server.js');
  const serverJs = readTextSafe(serverJsPath) || '';

  const checkPayload = name => {
    const cur = readTextSafe(path.join(root, name));
    const pay = readTextSafe(path.join(payloadDir, name));
    return { installed: cur !== null, upToDate: cur !== null && cur === pay };
  };

  const cli = checkPayload('lh-cli.mjs');
  const codex = checkPayload('lh-codex.mjs');
  const icloud = checkPayload('lh-icloud-sync.mjs');

  const userPluginsDir = getUserPluginsDir();
  const plugins = {};
  for (const id of bundledPlugins) {
    const srcDist = path.join(payloadDir, 'plugins', id, 'dist');
    const dstDist = path.join(userPluginsDir, id, 'dist');
    const files = listFilesInDir(srcDist);
    const installed = files.length > 0 && files.every(f => fs.existsSync(path.join(dstDist, f)));
    const upToDate = installed && files.every(f => readTextSafe(path.join(dstDist, f)) === readTextSafe(path.join(srcDist, f)));
    plugins[id] = { installed, upToDate };
  }

  const serverChunks = listJsFiles(path.join(root, '.next', 'server', 'chunks'));
  const staticChunks = listJsFiles(path.join(root, '.next', 'static', 'chunks'));

  let providerSourcePatched = 0, providerSourceTotal = 0;
  let keyPresentPatched = 0, keyPresentTotal = 0;
  let apiModelsPatched = 0, apiModelsTotal = 0;

  for (const f of serverChunks) {
    const text = fs.readFileSync(f, 'utf8');
    if (/configureProviderSource\)\(\{isCustom:/.test(text)) {
      providerSourceTotal++;
      if (text.includes('process.lhCodex?.sync')) providerSourcePatched++;
    }
    if (text.includes('{id:"chatgpt",envVar:"",keyPresent:')) {
      keyPresentTotal++;
      if (text.includes('{id:"codex-cli",envVar:"",keyPresent:!!process.lhCodex?.enabled()}')) keyPresentPatched++;
    }
    if (text.includes('Model catalog refresh failed')) {
      apiModelsTotal++;
      if (text.includes('x-learnharness-codex-cli')) apiModelsPatched++;
    }
  }

  let uiBillingOk = false, uiSettingsOk = false;
  for (const f of staticChunks) {
    const text = fs.readFileSync(f, 'utf8');
    if (text.includes('CLI billing') && text.includes('provider==="codex-cli"')) uiBillingOk = true;
    if (text.includes('function LocalCodexCLI()') && text.includes('(LocalCodexCLI,{})')) uiSettingsOk = true;
  }

  return {
    version,
    exists: fs.existsSync(serverJsPath),
    serverJsCodexOk: serverJs.includes('process.lhCodex'),
    serverJsICloudOk: serverJs.includes('lh-icloud-sync.mjs'),
    cli,
    codex,
    icloud,
    plugins,
    providerSource: `${providerSourcePatched}/${providerSourceTotal}`,
    providerSourceOk: providerSourceTotal > 0 && providerSourcePatched === providerSourceTotal,
    keyPresent: `${keyPresentPatched}/${keyPresentTotal}`,
    keyPresentOk: keyPresentTotal > 0 && keyPresentPatched === keyPresentTotal,
    apiModels: `${apiModelsPatched}/${apiModelsTotal}`,
    apiModelsOk: apiModelsTotal > 0 && apiModelsPatched === apiModelsTotal,
    uiBillingOk,
    uiSettingsOk,
  };
}

function printStatus(root) {
  const s = inspectStatus(root);
  console.log(`\nLearnHarness (${process.platform}): ${root}`);
  if (!s.exists) {
    console.log('  [!] Не найден server.js. Укажите путь через --target <путь>.');
    return s;
  }
  const mark = ok => (ok ? '[OK]' : '[НЕ ПРОПАТЧЕНО]');
  const modMark = m => (m.upToDate ? '[OK (актуальный)]' : m.installed ? '[УСТАРЕЛ — обновится]' : '[ОТСУТСТВУЕТ]');
  console.log(`  Версия LearnHarness : ${s.version}`);
  console.log(`  server.js (Codex)   : ${mark(s.serverJsCodexOk)}`);
  console.log(`  server.js (iCloud)  : ${mark(s.serverJsICloudOk)}`);
  console.log(`  lh-cli.mjs          : ${modMark(s.cli)}`);
  console.log(`  lh-codex.mjs        : ${modMark(s.codex)}`);
  console.log(`  lh-icloud-sync.mjs  : ${modMark(s.icloud)}`);
  console.log(`  Provider registry   : ${mark(s.providerSourceOk)} (${s.providerSource})`);
  console.log(`  Provider status     : ${mark(s.keyPresentOk)} (${s.keyPresent})`);
  console.log(`  /api/models route   : ${mark(s.apiModelsOk)} (${s.apiModels})`);
  console.log(`  UI: CLI billing     : ${mark(s.uiBillingOk)}`);
  console.log(`  UI: External CLI    : ${mark(s.uiSettingsOk)}`);
  for (const id of bundledPlugins) {
    console.log(`  Plugin ${id.padEnd(12)} : ${modMark(s.plugins[id])}`);
  }
  return s;
}

function runPatch(root) {
  if (!fs.existsSync(path.join(root, 'server.js'))) {
    throw new Error(`Не найден LearnHarness по пути: ${root}`);
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupDir = path.join(backupsRoot, `backup-${process.platform}-${timestamp}`);
  const changes = [];
  const backedUp = new Set();

  function stageWrite(filePath, newContent, label) {
    const rel = path.relative(root, filePath);
    const existed = fs.existsSync(filePath);
    changes.push({ filePath, rel, existed, newContent, label });
  }

  // 1. Payload modules (Codex CLI + iCloud Sync)
  for (const name of ['lh-cli.mjs', 'lh-codex.mjs', 'lh-icloud-sync.mjs']) {
    const src = fs.readFileSync(path.join(payloadDir, name), 'utf8');
    const dst = path.join(root, name);
    const cur = readTextSafe(dst);
    if (cur !== src) stageWrite(dst, src, `обновить ${name}`);
  }

  // 2. server.js (hooks both iCloud Sync + Codex CLI)
  {
    const f = path.join(root, 'server.js');
    const res = patchServerJs(fs.readFileSync(f, 'utf8'));
    if (res.error) throw new Error(res.error);
    if (res.changed) stageWrite(f, res.content, 'пропатчить server.js (Codex + iCloud Sync)');
  }

  // 3. Server chunks
  for (const f of listJsFiles(path.join(root, '.next', 'server', 'chunks'))) {
    let text = fs.readFileSync(f, 'utf8');
    let modified = false;
    const labels = [];

    const r1 = patchProviderSource(text);
    if (r1.changed) { text = r1.content; modified = true; labels.push('providerSource'); }

    const r2 = patchKeyPresent(text);
    if (r2.changed) { text = r2.content; modified = true; labels.push('keyPresent'); }

    const r3 = patchApiModels(text);
    if (r3.changed) { text = r3.content; modified = true; labels.push('api/models'); }

    if (modified) stageWrite(f, text, `чанк сервера (${labels.join(', ')})`);
  }

  // 4. Static UI chunks
  for (const f of listJsFiles(path.join(root, '.next', 'static', 'chunks'))) {
    const text = fs.readFileSync(f, 'utf8');
    if (!text.includes('group-external-cli') && !text.includes('Billing is determined by your external CLI configuration')) continue;
    const res = patchUiChunk(text);
    if (res.error) throw new Error(`${path.basename(f)}: ${res.error}`);
    if (res.changed) stageWrite(f, res.content, 'UI-чанк (External CLI + billing)');
  }

  // 5. Bundled Community plugins (anki-sync, icloud-sync) -> user data/plugins/<id>/dist/
  const pluginChanges = [];
  const userPluginsDir = getUserPluginsDir();
  for (const id of bundledPlugins) {
    const srcDist = path.join(payloadDir, 'plugins', id, 'dist');
    const dstDist = path.join(userPluginsDir, id, 'dist');
    for (const file of listFilesInDir(srcDist)) {
      const srcContent = fs.readFileSync(path.join(srcDist, file), 'utf8');
      const dstFile = path.join(dstDist, file);
      if (readTextSafe(dstFile) !== srcContent) {
        pluginChanges.push({ filePath: dstFile, label: `плагин ${id}/${file}`, newContent: srcContent });
      }
    }
  }

  if (!changes.length && !pluginChanges.length) {
    console.log('\n[OK] LearnHarness уже полностью пропатчен (Codex CLI + iCloud Sync + плагины). Изменения не требуются.');
    return;
  }

  console.log(`\nЗапланировано изменений: ${changes.length + pluginChanges.length}${dryRun ? ' (режим --dry-run, файлы НЕ изменяются)' : ''}`);
  for (const c of changes) {
    console.log(`  - ${c.rel} (${c.label})`);
  }
  for (const p of pluginChanges) {
    console.log(`  - ${p.filePath} (${p.label})`);
  }

  if (dryRun) return;

  if (changes.length) {
    fs.mkdirSync(backupDir, { recursive: true });
    const manifest = { createdAt: new Date().toISOString(), platform: process.platform, targetRoot: root, version: detectVersion(root), files: [] };
    for (const c of changes) {
      if (backedUp.has(c.rel)) continue;
      backedUp.add(c.rel);
      if (c.existed) {
        const dstBak = path.join(backupDir, c.rel);
        fs.mkdirSync(path.dirname(dstBak), { recursive: true });
        fs.copyFileSync(c.filePath, dstBak);
      }
      manifest.files.push({ rel: c.rel, existed: c.existed });
    }
    fs.writeFileSync(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    console.log(`\n[БЭКАП] Сохранено в: ${backupDir}`);

    for (const c of changes) {
      fs.writeFileSync(c.filePath, c.newContent, 'utf8');
    }
  }
  for (const p of pluginChanges) {
    fs.mkdirSync(path.dirname(p.filePath), { recursive: true });
    fs.writeFileSync(p.filePath, p.newContent, 'utf8');
  }
  console.log('[OK] Патч (Codex CLI + iCloud Sync + плагины) успешно применён!');
  printStatus(root);
}

function listBackups() {
  if (!fs.existsSync(backupsRoot)) return [];
  return fs.readdirSync(backupsRoot)
    .filter(d => fs.existsSync(path.join(backupsRoot, d, 'manifest.json')))
    .sort()
    .reverse();
}

function runRestore(backupName) {
  const list = listBackups();
  if (!list.length) {
    console.log('\n[!] Резервные копии не найдены.');
    return;
  }
  const chosen = backupName || list[0];
  const dir = path.join(backupsRoot, chosen);
  const manifestPath = path.join(dir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Резервная копия не найдена: ${chosen}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const root = manifest.targetRoot || targetRoot;
  console.log(`\nВосстановление из ${chosen} (версия ${manifest.version}) -> ${root}`);
  for (const entry of manifest.files) {
    const dest = path.join(root, entry.rel);
    if (entry.existed) {
      const src = path.join(dir, entry.rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
      console.log(`  [восстановлен] ${entry.rel}`);
    } else if (fs.existsSync(dest)) {
      fs.unlinkSync(dest);
      console.log(`  [удалён]       ${entry.rel}`);
    }
  }
  console.log('[OK] Восстановление завершено.');
}

async function interactiveMenu() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log('===========================================================');
    console.log('  LearnHarness Patcher: Codex CLI + iCloud Sync (Win/Mac)');
    console.log('===========================================================');
    printStatus(targetRoot);
    console.log('\nВыберите действие:');
    console.log('  1) Пропатчить / обновить LearnHarness (Codex CLI + iCloud Sync)');
    console.log('  2) Тестовый прогон без изменений (--dry-run)');
    console.log('  3) Восстановить из последней резервной копии');
    console.log('  4) Выход');
    const answer = (await rl.question('\nВведите номер [1-4]: ')).trim();
    if (answer === '1') runPatch(targetRoot);
    else if (answer === '2') {
      const s = inspectStatus(targetRoot);
      const allOk = s.serverJsCodexOk && s.serverJsICloudOk && s.cli.upToDate && s.codex.upToDate && s.icloud.upToDate && s.providerSourceOk && s.keyPresentOk && s.apiModelsOk && s.uiBillingOk && s.uiSettingsOk;
      console.log(allOk ? '\n[OK] Всё уже актуально, изменений не требуется.' : '\nНайдены непропатченные компоненты — выберите пункт 1 для применения.');
    } else if (answer === '3') runRestore();
    else console.log('Выход.');
  } finally {
    rl.close();
  }
}

try {
  if (hasFlag('--status')) {
    printStatus(targetRoot);
  } else if (hasFlag('--patch')) {
    runPatch(targetRoot);
  } else if (hasFlag('--restore')) {
    runRestore(getArg('--restore'));
  } else {
    await interactiveMenu();
  }
} catch (err) {
  console.error('\n[ОШИБКА]', err?.message || err);
  process.exitCode = 1;
}

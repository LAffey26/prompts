import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { Duplex } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const isWin = process.platform === 'win32';
const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

function findCodexExecutable() {
  if (isWin) {
    const bin = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'CodexCLI', 'bin', 'codex.exe');
    if (fs.existsSync(bin)) return bin;
    const alt = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
    if (fs.existsSync(alt)) return alt;
    return bin;
  }
  const candidates = [
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    path.join(os.homedir(), '.local', 'bin', 'codex'),
    path.join(os.homedir(), '.npm-global', 'bin', 'codex'),
    '/Applications/Codex.app/Contents/Resources/codex',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, 'codex');
    if (fs.existsSync(p)) return p;
  }
  return 'codex';
}

const executable = findCodexExecutable();
const binaryDir = path.isAbsolute(executable) ? path.dirname(executable) : '';
const winShell = isWin
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : (process.env.SHELL || '/bin/zsh');

export const available = () => {
  if (isWin) return fs.existsSync(winShell) && fs.existsSync(executable);
  return path.isAbsolute(executable) ? fs.existsSync(executable) : true;
};

export const levels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
const modelName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/;

export function cache() {
  try {
    const raw = fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8');
    return JSON.parse(raw.replace(/^\uFEFF/, '')).models
      .filter(m => m.visibility === 'list' && modelName.test(m.slug))
      .map(m => ({
        id: m.slug, name: m.display_name || m.slug,
        context: m.context_window, defaultLevel: m.default_reasoning_level,
        image: m.input_modalities?.includes('image') || false,
        levels: levels.filter(v => m.supported_reasoning_levels?.some(x => x.effort === v))
      }));
  } catch { return []; }
}

function environment() {
  // Keep the user's normal shell profile and installed command. No endpoint or proxy overrides.
  const env = {};
  for (const [k,v] of Object.entries(process.env)) {
    if (/^(?:PATH|PSMODULEPATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|PROGRAMFILES.*|COMMONPROGRAMFILES.*|PROGRAMDATA|ALLUSERSPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|HOME|USER|SHELL|USERPROFILE|USERDOMAIN|USERNAME|COMPUTERNAME|HOMEDRIVE|HOMEPATH|OS|PROCESSOR_.*|NUMBER_OF_PROCESSORS|CODEX_HOME|LANG|LC_.*|(?:HTTP|HTTPS|NO|ALL|WS|WSS)_PROXY|SSL_CERT_FILE|SYSTEMDRIVE)$/i.test(k)) {
      env[k] = v;
    }
  }
  const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH') || (isWin ? 'Path' : 'PATH');
  const extra = isWin
    ? (binaryDir ? [binaryDir] : [])
    : [binaryDir, '/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin')].filter(Boolean);
  env[key] = [...extra, env[key] || ''].filter(Boolean).join(path.delimiter);
  return env;
}

const standaloneRoot = path.dirname(new URL(import.meta.url).pathname.replace(isWin ? /^\/([A-Za-z]:)/ : /^$/, '$1'));
const WebSocket = createRequire(import.meta.url)(path.join(standaloneRoot, 'node_modules', 'ws', 'lib', 'websocket.js'));
const opts = () => ({cwd:os.tmpdir(), env:environment(), windowsHide:true, stdio:['pipe','pipe','pipe']});
const disconnected = 'Local Codex session disconnected. Try again.';
const noDaemon = isWin
  ? 'No local Codex session. Run codex app-server daemon start in PowerShell.'
  : 'No local Codex session. Run codex app-server daemon start in Terminal.';
const login = 'Sign in with ChatGPT in Codex CLI (codex login).';

function fault(e) {
  const err = JSON.stringify([e?.message,e?.codexErrorInfo,e?.additionalDetails,e?.code]);
  const codes=[
    [/\b403\b|forbidden|unsupported_country/i, 'HTTP 403. Access denied. Check network and account permissions.'],
    [/\b401\b|unauthorized|refresh_token|not logged in/i, login],
    [/\b429\b|rateLimitExceeded/i, 'Rate limit (429). Wait before retrying.'],
    [/usageLimitExceeded|quota|usage limit/i, 'Codex usage limit reached.'],
    [/serverOverloaded|-32001/i, 'Codex is busy. Try again later.'],
    [/contextWindowExceeded/i, 'Context limit reached. Use a shorter chat.'],
    [/modelNotFound|not supported|invalid model|model_not_found/i, 'Model or effort unavailable. Choose a different option.'],
    [/connection|stream disconnected|network|sending request|timed? out|timeout|proxy/i, 'Network connection failed in the Codex session.'],
    [/-3260[12]|badRequest/i, 'Request rejected by the local Codex app server.']
  ];
  return new Error(codes.find(([r])=>r.test(err))?.[1] || 'Codex did not complete the request.');
}

function isProxyRecoverable(err) {
  const msg = String(err?.message || '');
  return /HTTP 403|Network connection failed|Local Codex session disconnected/i.test(msg);
}

// Start or restart the daemon through the user's shell profile so proxy env (e.g. AI Unlocker) is applied.
function runDaemonAction(action) {
  return new Promise((resolve,reject)=>{
    const proc = isWin
      ? spawn(winShell, ['-NoLogo', '-NonInteractive', '-Command',
          `$ErrorActionPreference='Stop'; codex app-server daemon ${action}; exit $LASTEXITCODE`],
          {...opts(), stdio:'ignore'})
      : spawn(winShell, ['-l', '-c', `codex app-server daemon ${action}`],
          {...opts(), stdio:'ignore'});
    const timer=setTimeout(()=>{ proc.kill();reject(new Error(noDaemon)); },20000);
    proc.on('error',()=>{clearTimeout(timer);reject(new Error(noDaemon));});
    proc.on('close',code=>{clearTimeout(timer);if(code===0)resolve();else reject(new Error(noDaemon));});
  });
}

const startDaemon = () => runDaemonAction('start');
let restarting;
function restartDaemon() {
  if (!restarting) {
    console.info('[codex-cli] restarting daemon via user shell profile to refresh proxy');
    disconnect();
    restarting = runDaemonAction('restart').finally(() => { restarting = undefined; });
  }
  return restarting;
}

// The CLI's 'app-server proxy' is a byte stream to the local control socket.
// WebSocket frames go over that pipe. No HTTP server, TCP listener or bearer token.
let online, connecting;
function openConnection() {
  return new Promise((resolve,reject)=>{
    const child=spawn(executable,['app-server','proxy'],opts());
    let missing=false, closed=false, ready=false, sequence=0;
    const pending=new Map(), listeners=new Map();
    const io=Duplex.from({readable:child.stdout,writable:child.stdin});
    child.stderr.on('data',data=>{
      if(/10061|10060|not found|os error [23]\)|failed to connect|No such file|не удается найти|Connection refused/i.test(data.toString()))missing=true;
    });
    const ws=new WebSocket('ws://localhost/',{createConnection:()=>io,perMessageDeflate:false,handshakeTimeout:8000});
    const timer=setTimeout(()=>shutdown(new Error('Local Codex handshake timed out.')),18000);
    function shutdown(reason) {
      if(closed)return;
      closed=true;clearTimeout(timer);
      if(online===session)online=undefined;
      const err=reason || new Error(!ready && missing ? noDaemon : disconnected);
      for(const q of pending.values()){clearTimeout(q.timer);q.reject(err)}
      pending.clear();
      for(const fn of listeners.values())fn('closed',err);
      listeners.clear();
      reject(err);
      if(ws.readyState!==WebSocket.CLOSED)ws.terminate();
      if(child.exitCode===null && !child.killed)child.kill();
    }
    function send(data) {
      if(closed || ws.readyState!==WebSocket.OPEN) throw new Error(disconnected);
      ws.send(JSON.stringify(data));
    }
    function rpc(method,params,ms=30000) {
      return new Promise((ok,fail)=>{
        const id=++sequence;
        const timer=setTimeout(()=>{ pending.delete(id);fail(new Error('Codex timed out: '+method)); },ms);
        pending.set(id,{resolve:ok,reject:fail,timer});
        try {send({id,method,params})} catch(e){pending.delete(id);clearTimeout(timer);fail(e)}
      });
    }
    const session={rpc,listeners,close:()=>shutdown(),live:()=>!closed};
    child.on('error',()=>shutdown(new Error('Cannot start the local Codex client.')));
    child.on('close',()=>shutdown());
    io.on('error',()=>shutdown());
    ws.on('error',()=>shutdown());
    ws.on('close',()=>shutdown());
    ws.on('message',raw=>{
      if(closed)return;
      let msg;try{msg=JSON.parse(raw.toString())}catch{return}
      if(msg.method && msg.id!=null){
        send({id:msg.id,error:{code:-32601,message:'Unsupported in LearnHarness.'}});
        return;
      }
      if(msg.id!=null) {
        const p=pending.get(msg.id);
        if(!p)return;
        pending.delete(msg.id);clearTimeout(p.timer);
        if(msg.error)p.reject(fault(msg.error));else p.resolve(msg.result);
        return;
      }
      const id=msg.params?.threadId;
      if(id)listeners.get(id)?.(msg.method,msg.params);
    });
    ws.on('open',async()=>{
      try{
        await rpc('initialize',{clientInfo:{name:'learnharness',title:'LearnHarness',version:'0.9.3'}});
        send({method:'initialized',params:{}});
        const who=await rpc('account/read',{refreshToken:false});
        if(who?.account?.type!=='chatgpt')throw new Error(login);
        clearTimeout(timer);ready=true;
        console.info('[codex-cli] local session connected');
        resolve(session);
      }catch(e){shutdown(e)}
    });
  });
}
async function connect() {
  if(online?.live())return online;
  if(!connecting)connecting=(async()=>{
    try{return online=await openConnection()}
    catch(e){
      if(e.message!==noDaemon)throw e;
      await startDaemon();
      return online=await openConnection();
    }
  })().finally(()=>{connecting=undefined});
  return connecting;
}
export function disconnect(){online?.close()}
export const connected=()=>!!online?.live();

async function discoverOnce() {
  const {rpc}=await connect(),lookup=new Map(cache().map(m=>[m.id,m])),list=[];
  let cursor;
  do{
    const r=await rpc('model/list',{limit:100,includeHidden:false,cursor});
    for(const m of r.data||[]){
      if(m.hidden||!modelName.test(m.model))continue;
      list.push({id:m.model,name:m.displayName||m.model,context:lookup.get(m.model)?.context,
        defaultLevel:m.defaultReasoningEffort,image:m.inputModalities?.includes('image')||false,
        levels:levels.filter(v=>m.supportedReasoningEfforts?.some(x=>x.reasoningEffort===v))});
    }
    cursor=r.nextCursor;
  }while(cursor&&list.length<1000);
  if(!list.length)throw new Error('No models returned by Codex CLI.');
  return list;
}

export async function discover() {
  try {
    return await discoverOnce();
  } catch (e) {
    if (!isProxyRecoverable(e)) throw e;
    await restartDaemon();
    return await discoverOnce();
  }
}

function runTurn(session,threadId,params,signal,onDelta) {
  const {listeners,rpc}=session;
  return new Promise((resolve,reject)=>{
    let finished=false,turnId,answer='',usage={},actualError;
    const deltas=new Map(), commentaryIds=new Set();
    const cancelTurn=()=>{if(turnId && session.live())rpc('turn/interrupt',{threadId,turnId},4000).catch(()=>{})};
    const abort=()=>{cancelTurn();end(new Error('Cancelled.'))};
    const timer=setTimeout(()=>{cancelTurn();end(new Error('Codex turn timed out.'))},15*60*1000);
    function end(err){
      if(finished)return;
      finished=true;clearTimeout(timer);listeners.delete(threadId);signal?.removeEventListener('abort',abort);
      if(err)reject(err);
      else resolve({text:answer,usage:{input_tokens:usage.inputTokens||0,cached_input_tokens:usage.cachedInputTokens||0,
        output_tokens:usage.outputTokens||0,reasoning_output_tokens:usage.reasoningOutputTokens||0}});
    }
    const take=item=>{
      if(item?.type==='agentMessage' && item.phase!=='commentary' && item.text?.trim())answer=item.text;
    };
    listeners.set(threadId,(method,data)=>{
      if(method==='closed')return end(data);
      if(method==='turn/started')turnId=data.turn.id;
      if(data.turnId && turnId && data.turnId!==turnId)return;
      if(method==='item/started' && data.item?.phase==='commentary' && data.item.id) {
        commentaryIds.add(data.item.id);
      }
      if(method==='item/agentMessage/delta' && data.delta){
        deltas.set(data.itemId,(deltas.get(data.itemId)||'')+data.delta);
        if(!commentaryIds.has(data.itemId) && onDelta) {
          try { onDelta(data.delta, data.itemId); } catch {}
        }
      }
      if(method==='item/completed'){
        take(data.item);
        if(data.item?.phase==='commentary'){
          commentaryIds.add(data.item.id);
          deltas.delete(data.item.id);
        }
      }
      if(method==='thread/tokenUsage/updated')usage=data.tokenUsage?.last||{};
      if(method==='error' && !data.willRetry)actualError=fault(data.error);
      if(method==='turn/completed'){
        if(data.turn.status==='interrupted')return end(new Error('Cancelled.'));
        if(data.turn.status!=='completed')return end(actualError||fault(data.turn.error));
        for(const item of data.turn.items||[])take(item);
        if(!answer)answer=[...deltas.values()].at(-1)||'';
        if(!answer.trim())return end(actualError||new Error('Codex returned an empty response.'));
        end();
      }
    });
    if(signal?.aborted)return abort();
    signal?.addEventListener('abort',abort,{once:true});
    rpc('turn/start',{threadId,...params}).then(res=>{
      turnId=res.turn.id;
      if(finished && signal?.aborted)cancelTurn();
    }).catch(end);
  });
}

async function executeOnce({model,effort,input,instructions,schema,signal,onDelta}) {
  const session=await connect();
  if(signal?.aborted)throw new Error('Cancelled.');
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'LearnHarness-cli-'));
  let threadId;
  try {
    const info=await session.rpc('thread/start',{
      model,ephemeral:true,cwd,approvalPolicy:'never',sandbox:'read-only',
      config:{features:{apps:false,plugins:false,shell_tool:false,unified_exec:false,computer_use:false,
        multi_agent:false,multi_agent_v2:false,hooks:false,memories:false},web_search:'disabled'},
      developerInstructions:instructions
    });
    threadId=info.thread?.id;
    if(!threadId || !info.thread.ephemeral)throw new Error('Codex could not start a temporary conversation.');
    if(info.model!==model)throw new Error('Codex did not select the requested model.');
    return await runTurn(session,threadId,{input,effort,...(schema?{outputSchema:schema}:{})},signal,onDelta);
  } finally {
    if(threadId && session.live())await session.rpc('thread/unsubscribe',{threadId},3000).catch(()=>{});
    try{fs.rmdirSync(cwd)}catch{}
  }
}

export async function execute({model,effort,prompt,instructions,images=[],schema,signal,onDelta}) {
  if (!modelName.test(model) || !levels.includes(effort))throw new Error('Invalid Codex model or effort.');
  if(signal?.aborted)throw new Error('Cancelled.');
  const input=images.map(img=>{
    if(!/^image\/(?:png|jpeg|webp|gif)$/.test(img.mimeType)||typeof img.data!=='string'||img.data.length>32*1024*1024)
      throw new Error('Unsupported image or size.');
    return {type:'image',url:'data:'+img.mimeType+';base64,'+img.data};
  });
  input.push({type:'text',text:prompt,text_elements:[]});
  let streamed=false;
  const wrappedOnDelta = onDelta ? (delta, itemId) => { streamed = true; onDelta(delta, itemId); } : undefined;
  try {
    return await executeOnce({model,effort,input,instructions,schema,signal,onDelta:wrappedOnDelta});
  } catch (e) {
    if (streamed || signal?.aborted || !isProxyRecoverable(e)) throw e;
    await restartDaemon();
    if (signal?.aborted) throw new Error('Cancelled.');
    return await executeOnce({model,effort,input,instructions,schema,signal,onDelta:wrappedOnDelta});
  }
}

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { claudeInvocation, ingestClaudeEvent, safeHost, safeProvider, sshInvocation, sshTarget } from './core.mjs';
import { isRemoteAbsolutePath, remoteDirectoryCommand, remoteNodeCommand, remotePathName } from './remote.mjs';

const execFileAsync = promisify(execFile);
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const publicDir = path.join(root, 'public');
const dataDir = process.env.CLAUDE_WORKBENCH_DATA_DIR || path.join(root, 'data');
const stateFile = path.join(dataDir, 'state.json');
const port = Number(process.env.PORT || 8787);
await fsp.mkdir(dataDir, { recursive: true, mode: 0o700 });
await fsp.chmod(dataDir, 0o700);
const sshAskpassPath = path.join(dataDir, '.ssh-askpass');
await fsp.writeFile(sshAskpassPath, '#!/bin/sh\nprintf \'%s\\n\' "$CLAUDE_WORKBENCH_SSH_PASSWORD"\n', { mode: 0o700 });
await fsp.chmod(sshAskpassPath, 0o700);
let state;
try { state = JSON.parse(await fsp.readFile(stateFile, 'utf8')); await fsp.chmod(stateFile, 0o600); }
catch { state = { projects: [], threads: [], providers: [], hosts: [], selectedProviderId: null }; }
state.projects ||= []; state.threads ||= []; state.providers ||= []; state.hosts ||= [];
const clients = new Set();
const runs = new Map();

function save() {
  const tmp = `${stateFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, stateFile);
}
function publicState() {
  return { projects: state.projects, threads: state.threads, providers: state.providers.map(safeProvider), hosts: state.hosts.map(safeHost), selectedProviderId: state.selectedProviderId };
}
function sshOptions(host, command) { return sshInvocation(host, command, sshAskpassPath); }
function runSsh(host, command, options = {}) {
  const invocation = sshOptions(host, command);
  return execFileAsync(invocation.command, invocation.args, { ...options, cwd: invocation.cwd, env: invocation.env });
}
function broadcast(type, value) {
  const data = `data: ${JSON.stringify({ type, value })}\n\n`;
  for (const client of clients) client.write(data);
}
function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
function fail(res, status, message) { json(res, status, { error: message }); }
function need(body, key, limit = 500) {
  const value = String(body[key] ?? '').trim();
  if (!value || value.length > limit) throw new Error(`${key} 必填且不能超过 ${limit} 字符`);
  return value;
}
function projectById(id) { const p = state.projects.find(p => p.id === id); if (!p) throw new Error('项目不存在'); return p; }
function threadById(id) { const t = state.threads.find(t => t.id === id); if (!t) throw new Error('会话不存在'); return t; }
async function bodyOf(req) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 1024 * 1024) throw new Error('请求过大'); }
  return raw ? JSON.parse(raw) : {};
}
function updateThread(thread) { thread.updatedAt = Date.now(); save(); broadcast('thread', thread); }
function addProvider(body, source = 'local') {
  const provider = {
    id: crypto.randomUUID(), name: need(body, 'name', 100),
    baseUrl: String(body.baseUrl || '').trim(), model: String(body.model || '').trim(),
    haikuModel: String(body.haikuModel || '').trim(), sonnetModel: String(body.sonnetModel || '').trim(),
    opusModel: String(body.opusModel || '').trim(), authType: body.authType === 'authToken' ? 'authToken' : 'apiKey',
    apiKey: String(body.apiKey || '').trim(), source
  };
  if (provider.baseUrl && !/^https?:\/\/[^\s]+$/.test(provider.baseUrl)) throw new Error('API 地址必须为 http 或 https URL');
  state.providers.push(provider); save(); broadcast('state', publicState());
  return safeProvider(provider);
}
async function ccswitchImport() {
  const db = process.env.CLAUDE_WORKBENCH_CCSWITCH_DB || path.join(os.homedir(), '.cc-switch', 'cc-switch.db');
  await fsp.access(db);
  const { stdout } = await execFileAsync('sqlite3', ['-readonly', '-json', db, "SELECT id,name,settings_config FROM providers WHERE app_type='claude'"], { maxBuffer: 2 * 1024 * 1024 });
  const rows = JSON.parse(stdout || '[]');
  let imported = 0;
  for (const row of rows) {
    const sourceId = `cc-switch:${row.id}`;
    if (state.providers.some(p => p.sourceId === sourceId)) continue;
    let settings;
    try { settings = JSON.parse(row.settings_config || '{}'); } catch { continue; }
    const env = settings.env || {};
    state.providers.push({
      id: crypto.randomUUID(), sourceId, source: 'cc-switch', name: row.name,
      baseUrl: env.ANTHROPIC_BASE_URL || '',
      apiKey: env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '',
      authType: env.ANTHROPIC_AUTH_TOKEN ? 'authToken' : 'apiKey',
      model: settings.model || env.ANTHROPIC_MODEL || '',
      haikuModel: env.ANTHROPIC_DEFAULT_HAIKU_MODEL || '',
      sonnetModel: env.ANTHROPIC_DEFAULT_SONNET_MODEL || '',
      opusModel: env.ANTHROPIC_DEFAULT_OPUS_MODEL || ''
    });
    imported++;
  }
  save(); broadcast('state', publicState());
  return { imported };
}

function startRun(thread, prompt) {
  const project = projectById(thread.projectId);
  const host = project.hostId ? state.hosts.find(h => h.id === project.hostId) : null;
  const provider = project.kind === 'local' ? state.providers.find(p => p.id === (thread.providerId || state.selectedProviderId)) : null;
  const invocation = claudeInvocation(project, host, thread, provider, prompt, sshAskpassPath);
  const reply = { id: crypto.randomUUID(), role: 'assistant', content: '', activities: [], status: 'running', createdAt: Date.now() };
  thread.turns.push(reply); thread.status = 'running'; updateThread(thread);
  const child = spawn(invocation.command, invocation.args, {
    cwd: invocation.cwd, env: invocation.env, stdio: ['pipe', 'pipe', 'pipe']
  });
  runs.set(thread.id, child);
  child.stdin.on('error', () => {});
  child.stdin.end(invocation.input);
  const stream = { sawDelta: false, sessionId: null };
  let buffer = '', stderr = '', finished = false, flushTimer = null;
  const flush = () => { flushTimer = null; updateThread(thread); };
  const schedule = () => { if (!flushTimer) flushTimer = setTimeout(flush, 80); };
  child.stdout.on('data', chunk => {
    buffer += chunk.toString();
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at).trim(); buffer = buffer.slice(at + 1);
      if (!line) continue;
      try { ingestClaudeEvent(reply, JSON.parse(line), stream); schedule(); }
      catch { /* Claude can emit non-JSON diagnostics. */ }
    }
  });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); stderr = stderr.slice(-4000); });
  const complete = (code, error) => {
    if (finished) return;
    finished = true; runs.delete(thread.id);
    if (flushTimer) clearTimeout(flushTimer);
    if (stream.sessionId) thread.claudeSessionId = stream.sessionId;
    reply.status = reply.status === 'cancelled' ? 'cancelled' : (code === 0 && !reply.error ? 'done' : 'error');
    if (reply.status === 'error') reply.error ||= error?.message || stderr.trim() || `Claude Code 退出码 ${code}`;
    thread.status = 'idle'; updateThread(thread);
  };
  child.on('error', error => complete(-1, error));
  child.on('close', code => complete(code));
}

async function projectContext(project) {
  if (project.kind === 'local') {
    const entries = await fsp.readdir(project.path, { withFileTypes: true });
    const files = entries.filter(e => !e.name.startsWith('.') && e.name !== 'node_modules').slice(0, 100).map(e => ({ name: e.name, dir: e.isDirectory() }));
    let branch = '';
    try { branch = (await execFileAsync('git', ['branch', '--show-current'], { cwd: project.path, timeout: 3000 })).stdout.trim(); } catch {}
    return { files, branch };
  }
  const host = state.hosts.find(h => h.id === project.hostId);
  if (!host) throw new Error('SSH 主机不存在');
  const cmd = remoteNodeCommand(({ projectPath }) => {
    const fs = require('node:fs');
    const { execFileSync } = require('node:child_process');
    const files = fs.readdirSync(projectPath, { withFileTypes: true }).filter(e => !e.name.startsWith('.') && e.name !== 'node_modules').slice(0, 100).map(e => ({ name: e.name, dir: e.isDirectory() }));
    let branch = '';
    try { branch = execFileSync('git', ['branch', '--show-current'], { cwd: projectPath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch {}
    console.log(JSON.stringify({ files, branch }));
  }, { projectPath: project.path });
  const { stdout } = await runSsh(host, cmd, { timeout: 12000, maxBuffer: 256 * 1024 });
  return JSON.parse(stdout.trim());
}

function modelNamesFromSettings(settings) {
  const env = settings?.env || {};
  return [settings?.model, env.ANTHROPIC_MODEL, env.ANTHROPIC_DEFAULT_HAIKU_MODEL,
    env.ANTHROPIC_DEFAULT_SONNET_MODEL, env.ANTHROPIC_DEFAULT_OPUS_MODEL,
    env.ANTHROPIC_SMALL_FAST_MODEL].filter(value => typeof value === 'string' && value.trim());
}

async function projectModels(project) {
  if (project.kind === 'local') {
    const models = [...modelNamesFromSettings({ env: process.env })];
    const files = [path.join(os.homedir(), '.claude', 'settings.json'),
      path.join(project.path, '.claude', 'settings.json'), path.join(project.path, '.claude', 'settings.local.json')];
    for (const file of files) {
      try { models.push(...modelNamesFromSettings(JSON.parse(await fsp.readFile(file, 'utf8')))); } catch {}
    }
    return { models: [...new Set(models)] };
  }
  const host = state.hosts.find(h => h.id === project.hostId);
  if (!host) throw new Error('SSH 主机不存在');
  // Emit only model-related values. Remote settings may also contain credentials, which must never leave the host.
  const cmd = remoteNodeCommand(({ projectPath }) => {
    const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
    const keys = ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL'];
    const models = keys.map(key => process.env[key] || '');
    for (const file of [path.join(os.homedir(), '.claude/settings.json'), path.join(projectPath, '.claude/settings.json'), path.join(projectPath, '.claude/settings.local.json')]) {
      try {
        const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (typeof settings.model === 'string') models.push(settings.model);
        for (const key of keys) if (typeof settings.env?.[key] === 'string') models.push(settings.env[key]);
      } catch {}
    }
    console.log(JSON.stringify([...new Set(models.filter(Boolean))]));
  }, { projectPath: project.path });
  const { stdout } = await runSsh(host, cmd, { timeout: 12000, maxBuffer: 65536 });
  try { return { models: JSON.parse(stdout.trim()) }; } catch { return { models: [] }; }
}

async function readProjectFile(project, name) {
  if (!name || name.includes('\0')) throw new Error('文件名无效');
  if (project.kind === 'local') {
    const rootPath = await fsp.realpath(project.path);
    const filePath = await fsp.realpath(path.resolve(project.path, name));
    if (!filePath.startsWith(rootPath + path.sep)) throw new Error('文件不在项目中');
    const stat = await fsp.stat(filePath);
    if (!stat.isFile() || stat.size > 256 * 1024) throw new Error('仅支持预览 256 KB 以下的文件');
    return (await fsp.readFile(filePath, 'utf8')).slice(0, 256 * 1024);
  }
  if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') throw new Error('远程预览仅支持顶层文件');
  const host = state.hosts.find(h => h.id === project.hostId);
  if (!host) throw new Error('SSH 主机不存在');
  const cmd = remoteNodeCommand(({ projectPath, name }) => {
    const fs = require('node:fs'), path = require('node:path');
    const file = path.join(projectPath, name);
    if (!fs.statSync(file).isFile()) throw new Error('所选路径不是文件');
    const fd = fs.openSync(file, 'r');
    try { const buffer = Buffer.alloc(262144); process.stdout.write(buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0))); }
    finally { fs.closeSync(fd); }
  }, { projectPath: project.path, name });
  return (await runSsh(host, cmd, { timeout: 15000, maxBuffer: 300000 })).stdout;
}

async function projectDiff(project) {
  if (project.kind === 'local') {
    return (await execFileAsync('git', ['diff', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--', '.'], { cwd: project.path, timeout: 10000, maxBuffer: 512 * 1024 })).stdout;
  }
  const host = state.hosts.find(h => h.id === project.hostId);
  if (!host) throw new Error('SSH 主机不存在');
  const cmd = remoteNodeCommand(({ projectPath }) => {
    const { execFileSync } = require('node:child_process');
    process.stdout.write(execFileSync('git', ['diff', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--', '.'], { cwd: projectPath, maxBuffer: 512 * 1024 }));
  }, { projectPath: project.path });
  return (await runSsh(host, cmd, { timeout: 15000, maxBuffer: 512 * 1024 })).stdout;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${port}`);
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')) return fail(res, 403, '仅允许本机访问');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) return fail(res, 403, '跨站请求已拒绝');
    }
    if (url.pathname === '/api/events' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': connected\n\n'); clients.add(res); req.on('close', () => clients.delete(res)); return;
    }
    if (url.pathname === '/api/bootstrap' && req.method === 'GET') {
      let claude = '未找到'; try { claude = (await execFileAsync('claude', ['--version'], { timeout: 3000 })).stdout.trim(); } catch {}
      return json(res, 200, { ...publicState(), claude });
    }
    if (url.pathname === '/api/projects' && req.method === 'POST') {
      const body = await bodyOf(req);
      const kind = body.kind === 'ssh' ? 'ssh' : 'local';
      const projectPath = need(body, 'path', 2000);
      if (!(kind === 'ssh' ? isRemoteAbsolutePath(projectPath) : path.isAbsolute(projectPath))) throw new Error('项目路径必须是绝对路径');
      if (kind === 'local' && !(await fsp.stat(projectPath)).isDirectory()) throw new Error('本地路径不是文件夹');
      if (kind === 'ssh' && !state.hosts.some(h => h.id === body.hostId)) throw new Error('请选择 SSH 主机');
      const project = { id: crypto.randomUUID(), name: String(body.name || (kind === 'ssh' ? remotePathName(projectPath) : path.basename(projectPath)) || projectPath).trim().slice(0, 100), kind, path: projectPath, hostId: kind === 'ssh' ? body.hostId : null, createdAt: Date.now() };
      state.projects.push(project); save(); broadcast('state', publicState()); return json(res, 201, project);
    }
    let match = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
    if (match && req.method === 'DELETE') {
      const id = match[1]; projectById(id);
      if (state.threads.some(t => t.projectId === id && runs.has(t.id))) throw new Error('请先停止正在运行的会话');
      state.projects = state.projects.filter(p => p.id !== id); state.threads = state.threads.filter(t => t.projectId !== id);
      save(); broadcast('state', publicState()); return json(res, 200, { ok: true });
    }
    match = url.pathname.match(/^\/api\/projects\/([^/]+)\/context$/);
    if (match && req.method === 'GET') return json(res, 200, await projectContext(projectById(match[1])));
    match = url.pathname.match(/^\/api\/projects\/([^/]+)\/models$/);
    if (match && req.method === 'GET') return json(res, 200, await projectModels(projectById(match[1])));
    match = url.pathname.match(/^\/api\/projects\/([^/]+)\/file$/);
    if (match && req.method === 'GET') return json(res, 200, { content: await readProjectFile(projectById(match[1]), url.searchParams.get('name')) });
    match = url.pathname.match(/^\/api\/projects\/([^/]+)\/diff$/);
    if (match && req.method === 'GET') return json(res, 200, { diff: await projectDiff(projectById(match[1])) });
    if (url.pathname === '/api/threads' && req.method === 'POST') {
      const body = await bodyOf(req); projectById(body.projectId);
      const thread = { id: crypto.randomUUID(), projectId: body.projectId, title: '新会话', turns: [], status: 'idle', model: '', providerId: null, permissionMode: 'auto', createdAt: Date.now(), updatedAt: Date.now(), claudeSessionId: null };
      state.threads.push(thread); updateThread(thread); return json(res, 201, thread);
    }
    match = url.pathname.match(/^\/api\/threads\/([^/]+)$/);
    if (match && req.method === 'PATCH') {
      const thread = threadById(match[1]); if (runs.has(thread.id)) throw new Error('运行时不能修改会话设置');
      const body = await bodyOf(req);
      if (body.title !== undefined) thread.title = String(body.title).trim().slice(0, 120) || thread.title;
      if (body.model !== undefined) thread.model = String(body.model).trim().slice(0, 150);
      if (body.providerId !== undefined) { if (body.providerId && !state.providers.some(p => p.id === body.providerId)) throw new Error('供应商不存在'); thread.providerId = body.providerId || null; }
      if (body.permissionMode !== undefined) { if (!['default','auto','plan','acceptEdits','dontAsk'].includes(body.permissionMode)) throw new Error('无效权限模式'); thread.permissionMode = body.permissionMode; }
      updateThread(thread); return json(res, 200, thread);
    }
    if (match && req.method === 'DELETE') {
      const thread = threadById(match[1]); if (runs.has(thread.id)) throw new Error('请先停止会话');
      state.threads = state.threads.filter(t => t.id !== thread.id); save(); broadcast('state', publicState()); return json(res, 200, { ok: true });
    }
    match = url.pathname.match(/^\/api\/threads\/([^/]+)\/messages$/);
    if (match && req.method === 'POST') {
      const thread = threadById(match[1]); if (runs.has(thread.id)) throw new Error('会话正在运行');
      const prompt = need(await bodyOf(req), 'content', 100000);
      if (thread.title === '新会话') thread.title = prompt.split('\n')[0].slice(0, 44);
      thread.turns.push({ id: crypto.randomUUID(), role: 'user', content: prompt, createdAt: Date.now() });
      updateThread(thread); startRun(thread, prompt); return json(res, 202, { ok: true });
    }
    match = url.pathname.match(/^\/api\/threads\/([^/]+)\/stop$/);
    if (match && req.method === 'POST') {
      const thread = threadById(match[1]); const child = runs.get(thread.id);
      if (child) { const last = thread.turns.at(-1); if (last?.role === 'assistant') last.status = 'cancelled'; child.kill('SIGINT'); setTimeout(() => { if (runs.has(thread.id)) child.kill('SIGTERM'); }, 1500); }
      return json(res, 200, { ok: true });
    }
    match = url.pathname.match(/^\/api\/hosts\/([^/]+)\/directories$/);
    if (match && req.method === 'GET') {
      const host = state.hosts.find(h => h.id === match[1]); if (!host) throw new Error('SSH 主机不存在');
      const requestedPath = url.searchParams.get('path') || '';
      if (requestedPath.length > 2000 || requestedPath.includes('\0')) throw new Error('远程文件夹路径无效');
      try {
        const { stdout } = await runSsh(host, remoteDirectoryCommand(requestedPath), { timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
        return json(res, 200, JSON.parse(stdout.trim().split(/\r?\n/).at(-1)));
      } catch (error) {
        const detail = String(error.stderr || '').trim();
        if (/node.*(not found|not recognized|无法将|不是内部)/i.test(detail)) throw new Error('远程主机未找到 Node.js，请先安装 Node.js 并确保 SSH 登录后可以运行 node');
        throw new Error(detail.slice(-1500) || '无法读取远程目录，请检查 SSH 连接和目录权限');
      }
    }
    if (url.pathname === '/api/hosts' && req.method === 'POST') {
      const body = await bodyOf(req);
      const password = String(body.password ?? '');
      if (password.length > 4096 || password.includes('\0')) throw new Error('SSH 登录密码无效');
      const host = {
        id: crypto.randomUUID(), name: need(body, 'name', 100), hostname: need(body, 'hostname', 255),
        user: String(body.user || '').trim(), port: Number(body.port || 22),
        identityFile: String(body.identityFile || '').trim(), authType: password ? 'password' : 'key',
        ...(password ? { password } : {})
      };
      if (host.authType === 'password' && !host.user) throw new Error('使用密码登录时必须填写用户名');
      sshTarget(host); state.hosts.push(host); save(); broadcast('state', publicState()); return json(res, 201, safeHost(host));
    }
    match = url.pathname.match(/^\/api\/hosts\/([^/]+)$/);
    if (match && req.method === 'PATCH') {
      const host = state.hosts.find(h => h.id === match[1]); if (!host) throw new Error('SSH 主机不存在');
      const body = await bodyOf(req);
      const password = String(body.password ?? '');
      if (password.length > 4096 || password.includes('\0')) throw new Error('SSH 登录密码无效');
      const updated = {
        ...host,
        name: need(body, 'name', 100), hostname: need(body, 'hostname', 255),
        user: String(body.user || '').trim(), port: Number(body.port || 22),
        identityFile: String(body.identityFile || '').trim()
      };
      if (password) { updated.password = password; updated.authType = 'password'; }
      else if (body.clearPassword) { delete updated.password; updated.authType = 'key'; }
      else updated.authType = updated.password ? 'password' : 'key';
      if (updated.authType === 'password' && !updated.user) throw new Error('使用密码登录时必须填写用户名');
      sshTarget(updated); if (!updated.password) delete host.password; Object.assign(host, updated); save(); broadcast('state', publicState()); return json(res, 200, safeHost(host));
    }
    if (match && req.method === 'DELETE') {
      if (state.projects.some(p => p.hostId === match[1])) throw new Error('此主机仍有关联项目');
      state.hosts = state.hosts.filter(h => h.id !== match[1]); save(); broadcast('state', publicState()); return json(res, 200, { ok: true });
    }
    match = url.pathname.match(/^\/api\/hosts\/([^/]+)\/test$/);
    if (match && req.method === 'POST') {
      const host = state.hosts.find(h => h.id === match[1]); if (!host) throw new Error('SSH 主机不存在');
      const result = await runSsh(host, 'claude --version', { timeout: 12000 });
      return json(res, 200, { version: result.stdout.trim() });
    }
    if (url.pathname === '/api/providers' && req.method === 'POST') return json(res, 201, addProvider(await bodyOf(req)));
    match = url.pathname.match(/^\/api\/providers\/([^/]+)$/);
    if (match && req.method === 'PATCH') {
      const provider = state.providers.find(p => p.id === match[1]); if (!provider) throw new Error('供应商不存在');
      const body = await bodyOf(req);
      for (const key of ['name','baseUrl','model','haikuModel','sonnetModel','opusModel','authType']) if (body[key] !== undefined) provider[key] = String(body[key]).trim();
      if (body.apiKey) provider.apiKey = String(body.apiKey).trim();
      if (body.clearKey) provider.apiKey = '';
      save(); broadcast('state', publicState()); return json(res, 200, safeProvider(provider));
    }
    if (match && req.method === 'DELETE') {
      state.providers = state.providers.filter(p => p.id !== match[1]);
      if (state.selectedProviderId === match[1]) state.selectedProviderId = null;
      save(); broadcast('state', publicState()); return json(res, 200, { ok: true });
    }
    if (url.pathname === '/api/providers/activate' && req.method === 'POST') {
      const body = await bodyOf(req); if (body.id && !state.providers.some(p => p.id === body.id)) throw new Error('供应商不存在');
      state.selectedProviderId = body.id || null; save(); broadcast('state', publicState()); return json(res, 200, { ok: true });
    }
    if (url.pathname === '/api/providers/import-ccswitch' && req.method === 'POST') return json(res, 200, await ccswitchImport());
    if (url.pathname.startsWith('/api/')) return fail(res, 404, '接口不存在');
    const relative = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
    const file = path.resolve(publicDir, relative);
    if (!file.startsWith(publicDir + path.sep) && file !== path.join(publicDir, 'index.html')) return fail(res, 403, '禁止访问');
    try { if (!(await fsp.stat(file)).isFile()) return fail(res, 404, '文件不存在'); }
    catch { return fail(res, 404, '文件不存在'); }
    const ext = path.extname(file);
    const mime = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': `${mime}; charset=utf-8`, 'Cache-Control': 'no-store' });
    fs.createReadStream(file).on('error', () => res.end()).pipe(res);
  } catch (error) {
    if (!res.headersSent) fail(res, 400, error.message || '请求失败');
    else res.end();
  }
});
server.listen(port, '127.0.0.1', () => console.log(`Claude Workbench: http://127.0.0.1:${server.address().port}`));

function shutdown() {
  for (const child of runs.values()) child.kill('SIGINT');
  for (const client of clients) client.end();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

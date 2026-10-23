import { createComposerInputGuard } from './composer-input.js';
import { parseGitDiff } from './git-diff.js';

const app = document.querySelector('#app');
const composerInput = createComposerInputGuard();
const nativeDesktop = Boolean(window.__CLAUDE_WORKBENCH_NATIVE__ && window.webkit?.messageHandlers?.native);
let data = { projects: [], threads: [], providers: [], hosts: [], selectedProviderId: null, claude: '检测中' };
let projectId = localStorage.getItem('cw-project') || null;
let threadId = localStorage.getItem('cw-thread') || null;
let rightOpen = localStorage.getItem('cw-panel') === 'open' || (localStorage.getItem('cw-panel') !== 'closed' && window.innerWidth > 920);
let mobileSidebarOpen = false;
let modal = null, modalTab = 'providers', editProvider = null, editHost = null, projectKind = 'local';
let projectDraft = { name: '', path: '', hostId: '' };
let remoteBrowser = null, remoteDirectoryRequest = 0;
let context = {}, modelCatalog = {}, draft = '', toastTimer;
let panelTab = 'files', preview = null, diffCache = {};
let diffSelection = null, diffRequests = {}, diffReturnFocus = null;

const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
const attr = esc;
const activeProject = () => data.projects.find(p => p.id === projectId);
const activeThread = () => data.threads.find(t => t.id === threadId);
const projectThreads = id => data.threads.filter(t => t.projectId === id).sort((a,b) => b.updatedAt - a.updatedAt);

async function api(url, method = 'GET', body) {
  const response = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  let value; try { value = await response.json(); } catch { value = {}; }
  if (!response.ok) throw new Error(value.error || `请求失败 (${response.status})`);
  return value;
}
function toast(message, error = false) {
  const el = document.querySelector('#toast'); el.textContent = message;
  el.classList.toggle('error', error); el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 3600);
}
function short(value, max = 48) { value = String(value || ''); return value.length > max ? value.slice(0,max-1) + '…' : value; }
function splitMarkdownTableRow(line) {
  let value = line.trim();
  if (value.startsWith('|')) value = value.slice(1);
  if (value.endsWith('|')) value = value.slice(0, -1);
  const cells = [];
  let cell = '', inCode = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '\\' && value[i + 1] === '|') { cell += '|'; i++; continue; }
    if (char === '`') inCode = !inCode;
    if (char === '|' && !inCode) { cells.push(cell.trim()); cell = ''; }
    else cell += char;
  }
  cells.push(cell.trim());
  return cells;
}
function formatMarkdown(source) {
  const code = [], tables = [];
  let text = String(source || '').replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_,lang,body) => {
    code.push(`<pre><code>${esc(body)}</code></pre>`); return `@@CODE${code.length-1}@@`;
  });
  const lines = text.split('\n');
  const renderCell = cell => esc(cell).replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  for (let i = 0; i < lines.length - 1;) {
    const header = splitMarkdownTableRow(lines[i]);
    const separators = splitMarkdownTableRow(lines[i + 1]);
    const isTable = lines[i].includes('|') && lines[i + 1].includes('|') &&
      header.length > 1 && separators.length === header.length && separators.every(cell => /^:?-{3,}:?$/.test(cell));
    if (!isTable) { i++; continue; }

    const alignments = separators.map(cell => cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : 'left');
    const rows = [];
    let end = i + 2;
    while (end < lines.length && lines[end].trim() && lines[end].includes('|')) {
      rows.push(splitMarkdownTableRow(lines[end]));
      end++;
    }
    const heading = header.map((cell, index) => `<th style="text-align:${alignments[index]}">${renderCell(cell)}</th>`).join('');
    const body = rows.map(row => `<tr>${header.map((_, index) => `<td style="text-align:${alignments[index]}">${renderCell(row[index] || '')}</td>`).join('')}</tr>`).join('');
    const tableIndex = tables.push(`<div class="markdown-table-wrap"><table><thead><tr>${heading}</tr></thead><tbody>${body}</tbody></table></div>`) - 1;
    lines.splice(i, end - i, `\n\n@@TABLE${tableIndex}@@\n\n`);
    i++;
  }
  text = esc(lines.join('\n')).replace(/`([^`\n]+)`/g, '<code>$1</code>');
  text = text.replace(/^### (.*)$/gm,'<h3>$1</h3>').replace(/^## (.*)$/gm,'<h2>$1</h2>').replace(/^# (.*)$/gm,'<h1>$1</h1>');
  text = text.replace(/^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/gm,'<hr class="markdown-rule">');
  text = text.replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>');
  text = text.replace(/^[-*] (.*)$/gm,'<div>• &nbsp;$1</div>');
  text = text.split(/\n{2,}/).map(part => /^<(?:h\d|pre|div|hr\b)/.test(part) || /^@@(?:CODE|TABLE)/.test(part) ? part : `<p>${part.replace(/\n/g,'<br>')}</p>`).join('');
  text = text.replace(/@@TABLE(\d+)@@/g, (_,i) => tables[Number(i)]);
  return text.replace(/@@CODE(\d+)@@/g, (_,i) => code[Number(i)]);
}
function renderSidebar() {
  const projects = data.projects.map(p => {
    const threads = projectThreads(p.id);
    return `<button class="project-row ${p.id === projectId ? 'active' : ''}" data-action="select-project" data-id="${attr(p.id)}"><span class="project-icon">${p.kind === 'ssh' ? '⌁' : '▧'}</span><span class="project-name">${esc(p.name)}</span><span class="count">${threads.length || ''}</span></button>${p.id === projectId ? `<div class="project-threads">${threads.map(t => `<button class="thread-row ${t.id === threadId ? 'active' : ''}" data-action="select-thread" data-id="${attr(t.id)}"><span class="thread-dot ${t.status === 'running' ? 'running' : ''}"></span><span>${esc(t.title)}</span></button>`).join('') || '<div class="empty-side">尚无会话</div>'}</div>` : ''}`;
  }).join('');
  return `<aside class="sidebar"><div class="brand"><div class="brand-mark">✳</div><div><div class="brand-name">Claude Workbench</div><div class="brand-sub">LOCAL CODE WORKSPACE</div></div></div><div class="sidebar-top"><button class="nav-btn primary" data-action="new-thread"><span class="nav-icon">＋</span><span>新建会话</span></button><button class="nav-btn" data-action="search"><span class="nav-icon">⌕</span><span>搜索会话</span></button></div><div class="side-scroll"><div class="section-head"><span>项目</span><button data-action="add-project" title="添加项目">+</button></div>${projects || '<div class="empty-side">添加本地或 SSH 项目，开始使用 Claude Code。</div>'}</div><div class="sidebar-foot"><button class="foot-btn" data-action="settings"><span class="nav-icon">⚙</span><span>设置</span><span class="status-dot"></span></button></div></aside>`;
}
function renderWelcome() {
  return `<div class="welcome"><div class="welcome-card"><div class="hero-mark">✳</div><h1 class="hero-title">从一个项目开始</h1><p class="hero-desc">连接本机文件夹，或者通过 SSH 打开远程项目。每个项目都可以保留多个独立会话。</p><button class="button accent" data-action="add-project">＋ 添加项目</button></div></div>`;
}
function renderEmptyThread(project) {
  return `<div class="empty-hero"><div class="hero-mark">✳</div><div class="eyebrow">${project.kind === 'ssh' ? 'REMOTE WORKSPACE' : 'LOCAL WORKSPACE'}</div><h1 class="hero-title">在 ${esc(project.name)} 开始构建</h1><p class="hero-desc">向 Claude Code 描述任务。会话直接运行在${project.kind === 'ssh' ? '远程主机' : '本机'}项目目录中，进度和工具操作会显示在这里。</p><div class="suggestions"><button class="suggestion" data-action="suggest" data-text="请先阅读这个项目的结构，概括核心功能和运行方式。"><span class="s-icon">⌘</span><strong>了解项目</strong><small>概括结构与启动方式</small></button><button class="suggestion" data-action="suggest" data-text="请检查当前项目，找出最值得优先修复的问题，并说明原因。"><span class="s-icon">⌕</span><strong>检查代码</strong><small>寻找重要问题和改进点</small></button><button class="suggestion" data-action="suggest" data-text="请查看当前项目的未提交改动，帮我做一次代码审查。"><span class="s-icon">◇</span><strong>审查改动</strong><small>分析未提交的代码变更</small></button><button class="suggestion" data-action="suggest" data-text="请为这个项目整理下一步开发计划，并按优先级排序。"><span class="s-icon">▤</span><strong>制定计划</strong><small>整理清晰的下一步</small></button></div></div>`;
}
function renderActivity(a) {
  const summary = Object.entries(a.input || {}).slice(0,2).map(([k,v]) => `${k}: ${typeof v === 'string' ? short(v,100) : '[object]'}`).join(' · ');
  return `<div class="activity"><div class="activity-head"><span class="activity-symbol">${a.status === 'running' ? '◌' : a.status === 'error' ? '!' : '✓'}</span><span>${esc(a.tool)}</span></div>${summary ? `<small>${esc(summary)}</small>` : ''}${a.output ? `<details><summary>查看输出</summary><pre>${esc(short(a.output,4000))}</pre></details>` : ''}</div>`;
}
function renderMessages(thread) {
  return `<div class="chat-inner">${thread.turns.map(turn => turn.role === 'user' ? `<div class="message message-user"><div class="user-bubble">${esc(turn.content)}</div></div>` : `<div class="message"><div class="assistant-head"><span class="avatar">✳</span><span>Claude Code</span></div>${turn.activities?.map(renderActivity).join('') || ''}<div class="assistant-content">${formatMarkdown(turn.content)}</div>${turn.status === 'running' && !turn.content ? '<div class="typing"><i></i><i></i><i></i></div>' : ''}${turn.error ? `<div class="run-state error">${esc(turn.error)}</div>` : turn.status === 'cancelled' ? '<div class="run-state">已停止</div>' : turn.status === 'done' && turn.durationMs ? `<div class="run-state">完成 · ${Math.round(turn.durationMs/1000)} 秒${typeof turn.costUsd === 'number' ? ` · $${turn.costUsd.toFixed(3)}` : ''}</div>` : ''}</div>`).join('')}</div>`;
}
const changeLabels = { M: '已修改', A: '新增', D: '已删除', R: '已重命名', C: '已复制', T: '类型变更' };
function changeFileParts(path) {
  const parts = path.split('/'), name = parts.pop();
  return { name, directory: parts.join('/') };
}
function changeIcon(path) {
  const extension = path.split('.').pop().toLowerCase();
  return ['py','js','ts','json','md','css','html'].includes(extension) ? extension : 'file';
}
function changeTotals(additions, deletions) {
  return `<span class="change-totals" aria-label="新增 ${additions} 行，删除 ${deletions} 行"><span class="diff-additions">+${additions}</span><span class="diff-deletions">−${deletions}</span></span>`;
}
function renderChangedFiles(project, files) {
  return `<div class="change-files" role="list" aria-label="改动文件">${files.map((file, index) => {
    const { name, directory } = changeFileParts(file.path), kind = changeIcon(file.path);
    const selected = modal === 'diff' && diffSelection?.projectId === project.id && diffSelection.path === file.path;
    const label = changeLabels[file.status] || '已修改';
    return `<div role="listitem"><button class="change-file" data-action="open-diff" data-index="${index}" aria-label="${attr(file.path)}，${label}，新增 ${file.additions} 行，删除 ${file.deletions} 行" ${selected ? 'aria-current="true"' : ''} title="${attr(file.path)} · ${label}"><span class="change-file-icon" data-kind="${kind}" aria-hidden="true">${kind === 'file' ? '▤' : kind === 'json' ? '{}' : kind.toUpperCase()}</span><span class="change-file-info"><span class="change-file-name">${esc(name)}</span><span class="change-file-dir">${esc(directory || '项目根目录')}</span></span><span class="change-file-stats"><span class="diff-additions">+${file.additions}</span><span class="diff-deletions">−${file.deletions}</span></span><span class="change-status status-${file.status}" title="${label}" aria-hidden="true">${file.status}</span></button></div>`;
  }).join('')}</div>`;
}
function renderChanges(project) {
  const result = diffCache[project.id];
  if (!result || (result.loading && !result.files)) return '<p class="panel-muted" role="status">正在读取 Git 改动…</p>';
  if (result.error) return `<p class="panel-muted" role="alert">${esc(result.error)}</p>`;
  const files = result.files || [];
  if (!files.length) return '<div class="changes-empty"><span class="changes-empty-icon" aria-hidden="true">✓</span><strong>暂无改动</strong><p>工作区没有未提交的追踪文件改动。</p></div>';
  const totals = files.reduce((sum, file) => ({ additions: sum.additions + file.additions, deletions: sum.deletions + file.deletions }), { additions: 0, deletions: 0 });
  return `<div class="changes-summary"><span>${files.length} 个文件${result.loading ? ' · 刷新中…' : ''}</span>${changeTotals(totals.additions, totals.deletions)}</div>${renderChangedFiles(project, files)}<p class="changes-notice"><small>点击文件查看具体改动</small></p>`;
}
function renderDiffDialog() {
  const project = activeProject(), result = project && diffCache[project.id];
  if (!project) return '';
  const files = result?.files || [], index = files.findIndex(file => file.path === diffSelection?.path);
  const file = files[index];
  let editor = '<div class="diff-placeholder">正在读取改动…</div>';
  if (result?.error) editor = `<div class="diff-placeholder" role="alert">${esc(result.error)}</div>`;
  else if (file) {
    const { name, directory } = changeFileParts(file.path);
    const note = file.status === 'R' || file.status === 'C' ? `${file.oldPath} → ${file.path}` : directory || '项目根目录';
    const metadata = file.metadata.filter(line => /^(?:old mode|new mode|new file mode|deleted file mode|similarity index|dissimilarity index)/.test(line));
    const rows = file.hunks.map(hunk => `<tr class="diff-hunk"><td colspan="4">${esc(hunk.header)}</td></tr>${hunk.lines.map(line => `<tr class="diff-line diff-${line.type}"><td class="diff-line-number">${line.oldLine ?? ''}</td><td class="diff-line-number">${line.newLine ?? ''}</td><td class="diff-line-sign" aria-hidden="true">${line.type === 'added' ? '+' : line.type === 'removed' ? '−' : ''}</td><td class="diff-line-text"><code>${esc(line.text) || ' '}</code></td></tr>`).join('')}`).join('');
    editor = `<div class="diff-file-header"><div class="diff-file-heading"><h3>${esc(name)}</h3><p title="${attr(note)}">${esc(note)}</p></div><span class="change-status status-${file.status}">${changeLabels[file.status]}</span>${changeTotals(file.additions, file.deletions)}</div>${metadata.length ? `<div class="diff-metadata">${metadata.map(line => `<div>${esc(line)}</div>`).join('')}</div>` : ''}${file.binary ? '<div class="diff-placeholder">二进制文件已变更，无法显示文本差异。</div>' : rows ? `<div class="diff-code-scroll" tabindex="0" role="region" aria-label="${attr(file.path)} 的代码差异"><table class="diff-code" aria-label="代码改动，红色为删除，绿色为新增"><thead><tr><th scope="col">原行</th><th scope="col">新行</th><th colspan="2" scope="col">代码改动</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="diff-placeholder">文件路径或属性已变更，没有文本内容差异。</div>'}<div class="diff-editor-footer">原行 → 新行 · 绿色为新增，红色为删除${result.loading ? ' · 刷新中…' : ''}</div>`;
  } else if (result && !result.loading) editor = '<div class="diff-placeholder">当前文件已无改动，可选择其他文件。</div>';
  return `<div class="overlay diff-dialog" data-overlay><div class="modal diff-modal" role="dialog" aria-modal="true" aria-labelledby="diff-dialog-title"><div class="diff-modal-head"><div class="diff-modal-title"><h2 id="diff-dialog-title">未提交改动</h2><p>${esc(project.name)} · ${files.length} 个文件${file ? ` · ${index + 1} / ${files.length}` : ''}</p></div><div class="diff-modal-actions"><button class="button small" data-action="diff-previous" ${index <= 0 ? 'disabled' : ''} aria-label="上一个改动文件" title="上一个文件">↑</button><button class="button small" data-action="diff-next" ${index < 0 || index >= files.length - 1 ? 'disabled' : ''} aria-label="下一个改动文件" title="下一个文件">↓</button><button class="button small" data-action="refresh-diff" ${result?.loading ? 'disabled' : ''}>刷新</button><button class="modal-close" data-action="close-diff" aria-label="关闭改动详情">×</button></div></div><div class="diff-workspace"><nav class="diff-file-nav" aria-label="选择改动文件">${renderChangedFiles(project, files)}</nav><section class="diff-editor" aria-label="文件改动详情">${editor}</section></div></div></div>`;
}
function updatePanel() {
  const panel = document.querySelector('.right-panel'), project = activeProject();
  if (panel && project) panel.outerHTML = renderPanel(project);
}
function openDiff(index) {
  const file = diffCache[projectId]?.files?.[index];
  if (!file) return;
  const opening = modal !== 'diff';
  if (opening) diffReturnFocus = document.activeElement;
  diffSelection = { projectId, path: file.path }; modal = 'diff'; updatePanel(); renderModal();
  if (opening) document.querySelector('[data-action="close-diff"]')?.focus();
}
function closeDiff() {
  modal = null; renderModal(); updatePanel();
  if (diffReturnFocus?.isConnected) diffReturnFocus.focus();
  else document.querySelector(`.right-panel [data-action="open-diff"][data-index="${diffCache[projectId]?.files?.findIndex(file => file.path === diffSelection?.path)}"]`)?.focus();
  diffReturnFocus = null;
}
function renderPanel(project) {
  const info = context[project.id];
  const host = data.hosts.find(h => h.id === project.hostId);
  let content;
  if (panelTab === 'changes') {
    content = renderChanges(project);
  } else if (preview?.projectId === project.id) {
    content = `<div class="panel-title"><button class="back-button" data-action="close-preview">← 文件</button></div><div class="preview-name">${esc(preview.name)}</div>${preview.error ? `<p class="panel-muted">${esc(preview.error)}</p>` : `<pre class="file-preview">${esc(preview.content)}</pre>`}`;
  } else {
    content = `<div class="file-list"><div class="panel-title">项目文件</div>${info?.files ? info.files.length ? info.files.map(f => `<button class="file-row" data-action="open-file" data-name="${attr(f.name)}"><span>${f.dir ? '▧' : '▤'}</span>${esc(f.name)}</button>`).join('') : '<p class="panel-muted">目录为空</p>' : `<p class="panel-muted">${info?.error ? esc(info.error) : '正在读取目录…'}</p>`}</div>`;
  }
  return `<aside class="right-panel"><div class="panel-title"><span>项目概览</span><button data-action="toggle-panel">×</button></div><div class="panel-card"><div class="panel-label">项目路径</div><div class="panel-value">${esc(project.path)}</div></div><div class="panel-card"><div class="panel-label">运行位置</div><div class="panel-value">${project.kind === 'ssh' ? `SSH · ${esc(host?.name || '')}` : '本机 · Claude Code CLI'}</div></div>${info?.branch ? `<div class="panel-card"><div class="panel-label">Git 分支</div><div class="panel-value">⑂ ${esc(info.branch)}</div></div>` : ''}<div class="panel-tabs"><button class="${panelTab === 'files' ? 'active' : ''}" data-action="panel-tab" data-tab="files">文件</button><button class="${panelTab === 'changes' ? 'active' : ''}" data-action="panel-tab" data-tab="changes">改动</button></div>${content}<div style="margin-top:23px" class="button-row"><button class="button small" data-action="refresh-context">刷新</button><button class="button small" data-action="remove-project">移除项目</button></div></aside>`;
}
function renderComposer(project, thread) {
  const isRemote = project.kind === 'ssh';
  const providerId = thread.providerId || data.selectedProviderId || '';
  const providerOptions = data.providers.map(p => `<option value="${attr(p.id)}" ${p.id === providerId ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
  const provider = data.providers.find(p => p.id === providerId);
  const configured = isRemote ? modelCatalog[project.id] : provider ? [provider.model, provider.haikuModel, provider.sonnetModel, provider.opusModel] : modelCatalog[project.id];
  const models = [...new Set((configured || []).filter(Boolean))];
  if (thread.model && !models.includes(thread.model)) models.unshift(thread.model);
  const modelOptions = models.map(model => `<option value="${attr(model)}" ${thread.model === model ? 'selected' : ''}>${esc(model)}</option>`).join('');
  return `<div class="composer-wrap"><div class="composer"><textarea id="prompt" placeholder="向 Claude Code 描述任务…" ${thread.status === 'running' ? 'disabled' : ''}>${esc(draft)}</textarea><div class="composer-bottom"><div class="composer-controls">${isRemote ? `<span class="select-quiet">⌁ 远端配置</span>` : `<select id="provider-select" class="select-quiet" title="供应商"><option value="" ${!providerId ? 'selected' : ''}>默认供应商</option>${providerOptions}</select>`}<select id="model-select" class="select-quiet model-select" title="模型"><option value="" ${!thread.model ? 'selected' : ''}>默认模型</option>${modelOptions}</select><select id="mode-select" class="select-quiet" title="权限模式">${[['auto','自动'],['plan','计划'],['acceptEdits','接受编辑'],['dontAsk','只读']].map(([value,label]) => `<option value="${value}" ${thread.permissionMode === value ? 'selected' : ''}>${label}</option>`).join('')}</select></div><button class="send-btn ${thread.status === 'running' ? 'stop' : ''}" data-action="${thread.status === 'running' ? 'stop' : 'send'}" title="${thread.status === 'running' ? '停止' : '发送'}">${thread.status === 'running' ? '■' : '↑'}</button></div></div><div class="composer-note">${isRemote ? '远端 Claude Code 使用远程主机上的认证与供应商配置' : '通过本机 Claude Code CLI 运行 · Enter 发送，Shift+Enter 换行'}</div></div>`;
}
function render() {
  const project = activeProject(), thread = activeThread();
  app.innerHTML = `<div class="shell ${mobileSidebarOpen ? 'mobile-open' : ''}">${renderSidebar()}${mobileSidebarOpen ? '<div class="mobile-shade" data-action="toggle-sidebar"></div>' : ''}<main class="main"><header class="topbar"><button class="icon-btn mobile-menu" data-action="toggle-sidebar" title="项目列表">☰</button><div class="breadcrumb"><span class="crumb">工作区</span>${project ? `<span class="slash">/</span><span class="crumb"><strong>${esc(project.name)}</strong></span>` : ''}${thread ? `<span class="slash">/</span><span class="crumb">${esc(short(thread.title,35))}</span>` : ''}</div><div class="top-actions">${project ? `<span class="top-badge">${project.kind === 'ssh' ? '⌁ SSH' : '◉ 本机'}</span><button class="icon-btn" data-action="toggle-panel" title="项目概览">▤</button>` : ''}${thread ? `<button class="icon-btn" data-action="thread-menu" title="会话管理">⋯</button>` : ''}<button class="icon-btn" data-action="settings" title="设置">⚙</button></div></header>${!project ? renderWelcome() : `<div class="workspace"><div class="conversation"><div class="scroll-area" id="scroll-area">${thread && thread.turns.length ? renderMessages(thread) : renderEmptyThread(project)}</div>${thread ? renderComposer(project,thread) : ''}</div>${rightOpen ? renderPanel(project) : ''}</div>`}</main></div><div id="modal-root"></div>`;
  renderModal();
  if (thread?.turns.length) scrollBottom();
}
function renderConversation() {
  const thread = activeThread(), area = document.querySelector('#scroll-area');
  if (!area || !thread) return;
  const nearBottom = area.scrollHeight - area.scrollTop - area.clientHeight < 150;
  area.innerHTML = thread.turns.length ? renderMessages(thread) : renderEmptyThread(activeProject());
  if (nearBottom) scrollBottom();
  const crumb = document.querySelector('.breadcrumb .crumb:last-child');
  if (crumb && thread.title !== '新会话') crumb.textContent = short(thread.title,35);
  const send = document.querySelector('.send-btn');
  const input = document.querySelector('#prompt');
  if (send && input) { send.dataset.action = thread.status === 'running' ? 'stop' : 'send'; send.textContent = thread.status === 'running' ? '■' : '↑'; send.classList.toggle('stop',thread.status === 'running'); input.disabled = thread.status === 'running'; }
}
function scrollBottom() { const area = document.querySelector('#scroll-area'); if (area) requestAnimationFrame(() => area.scrollTop = area.scrollHeight); }
async function loadContext() {
  const project = activeProject(); if (!project || !rightOpen) return;
  const id = project.id; context[id] = undefined; render();
  try { context[id] = await api(`/api/projects/${id}/context`); }
  catch (e) { context[id] = { error: e.message }; }
  if (projectId === id) render();
}
async function loadModels(id) {
  try { const result = await api(`/api/projects/${id}/models`); modelCatalog[id] = result.models || []; }
  catch { modelCatalog[id] = []; }
  if (projectId === id) render();
}
async function loadDiff() {
  const project = activeProject(); if (!project) return;
  const id = project.id, request = (diffRequests[id] || 0) + 1; diffRequests[id] = request;
  diffCache[id] = { ...diffCache[id], loading: true, error: null }; updatePanel();
  try {
    const result = await api(`/api/projects/${id}/diff`);
    if (diffRequests[id] !== request) return;
    diffCache[id] = { files: parseGitDiff(result.diff), loading: false };
    const files = diffCache[id].files;
    if (modal === 'diff' && diffSelection?.projectId === id && files.length && !files.some(file => file.path === diffSelection.path)) diffSelection.path = files[0].path;
  } catch(e) { if (diffRequests[id] === request) diffCache[id] = { error: e.message, loading: false }; }
  if (projectId === id && diffRequests[id] === request) { updatePanel(); if (modal === 'diff') renderModal(); }
}
async function openFile(name) {
  const project=activeProject(); if(!project)return;
  preview={projectId:project.id,name,content:'正在读取…'};render();
  try { const result=await api(`/api/projects/${project.id}/file?name=${encodeURIComponent(name)}`);preview={projectId:project.id,name,content:result.content}; }
  catch(e) { preview={projectId:project.id,name,error:e.message}; }
  if(projectId===project.id)render();
}
async function selectProject(id) {
  projectId = id; panelTab='files'; preview=null; mobileSidebarOpen=false; localStorage.setItem('cw-project',id);
  const first = projectThreads(id)[0];
  if (first) { threadId = first.id; localStorage.setItem('cw-thread',threadId); }
  else { const thread = await api('/api/threads','POST',{ projectId:id }); if(!data.threads.some(t=>t.id===thread.id))data.threads.push(thread); threadId = thread.id; localStorage.setItem('cw-thread',threadId); }
  draft = ''; render(); loadContext(); loadModels(id);
}
async function newThread() {
  if (!activeProject()) { modal = 'project'; renderModal(); return; }
  const thread = await api('/api/threads','POST',{ projectId });
  if(!data.threads.some(t=>t.id===thread.id))data.threads.push(thread); threadId = thread.id; localStorage.setItem('cw-thread',threadId); draft = ''; render(); document.querySelector('#prompt')?.focus();
}
async function send() {
  const thread = activeThread(), input = document.querySelector('#prompt');
  const content = input?.value.trim(); if (!thread || !content || thread.status === 'running') return;
  const previousTurns = thread.turns;
  draft = ''; input.value = '';
  thread.turns = [...previousTurns, { id:'temp', role:'user', content, createdAt:Date.now() }];
  thread.status = 'running'; render(); scrollBottom();
  try { await api(`/api/threads/${thread.id}/messages`,'POST',{ content }); }
  catch(e) { thread.turns = previousTurns; thread.status = 'idle'; draft = content; render(); throw e; }
}
function captureProjectDraft() {
  for (const key of ['name', 'path', 'hostId']) {
    const input = document.querySelector(`#project-form [name="${key}"]`);
    if (input) projectDraft[key] = input.value;
  }
}
function closeRemoteBrowser() { remoteBrowser = null; remoteDirectoryRequest++; }
async function loadRemoteDirectory(directory = '', refresh = false) {
  captureProjectDraft();
  if (!projectDraft.hostId) { toast('请先选择 SSH 主机', true); return; }
  if (!remoteBrowser || remoteBrowser.hostId !== projectDraft.hostId) remoteBrowser = { hostId: projectDraft.hostId, cache: new Map(), menuOpen: true };
  const browser = remoteBrowser, request = ++remoteDirectoryRequest;
  browser.error = ''; browser.address = directory; browser.filter = ''; browser.menuOpen = true;
  const cached = !refresh && browser.cache.get(directory);
  browser.loading = !cached;
  if (cached) { browser.listing = cached; browser.address = cached.path; }
  updateRemoteBrowser();
  if (cached) return;
  try {
    const listing = await api(`/api/hosts/${encodeURIComponent(browser.hostId)}/directories?path=${encodeURIComponent(directory)}`);
    if (remoteBrowser !== browser || request !== remoteDirectoryRequest || modal !== 'project') return;
    browser.listing = listing; browser.address = listing.path;
    for (const [key, cached] of browser.cache) if (cached.path === listing.path) browser.cache.set(key, listing);
    browser.cache.set(directory, listing); browser.cache.set(listing.path, listing);
  } catch (error) {
    if (remoteBrowser !== browser || request !== remoteDirectoryRequest || modal !== 'project') return;
    browser.error = error.message;
  }
  if (remoteBrowser === browser && request === remoteDirectoryRequest && modal === 'project') { browser.loading = false; updateRemoteBrowser(); }
}
function remoteDirectoryOptions() {
  const b = remoteBrowser;
  if (b.loading) return '<li class="remote-list-status" role="status">正在读取文件夹…</li>';
  if (b.error) return `<li class="remote-list-status remote-error">${esc(b.error)}<button type="button" class="button small" data-action="remote-folder-go">重试</button></li>`;
  const folders = (b.listing?.folders || []).filter(folder => folder.name.toLowerCase().includes((b.filter || '').toLowerCase()));
  if (!folders.length) return `<li class="remote-list-status">${b.filter ? '没有匹配的文件夹' : '此目录没有子文件夹，可直接使用当前目录。'}</li>`;
  return folders.map(folder => `<li><button type="button" class="remote-folder-option" data-action="remote-folder-open" data-path="${attr(folder.path)}"><span class="remote-folder-icon" aria-hidden="true">▧</span><span>${esc(folder.name)}</span><span class="remote-folder-next" aria-hidden="true">›</span></button></li>`).join('');
}
function setRemoteDropdownOpen(open) {
  if (!remoteBrowser) return;
  remoteBrowser.menuOpen = open;
  const trigger = document.querySelector('#remote-folder-trigger'), panel = document.querySelector('#remote-folder-menu');
  if (trigger) trigger.setAttribute('aria-expanded', String(open));
  if (panel) panel.hidden = !open;
}
function updateRemoteBrowser() {
  if (!document.querySelector('#remote-folder-trigger')) { renderModal(); return; }
  const b = remoteBrowser, listing = b.listing;
  document.querySelector('.remote-browser').setAttribute('aria-busy', String(b.loading));
  document.querySelector('#remote-folder-path').value = b.address || '';
  document.querySelector('#remote-folder-filter').value = b.filter || '';
  const up = document.querySelector('[data-action="remote-folder-up"]');
  up.disabled = b.loading || !listing?.parent; up.dataset.path = listing?.parent || '';
  for (const action of ['remote-folder-home', 'remote-folder-go', 'remote-folder-refresh']) document.querySelector(`[data-action="${action}"]`).disabled = b.loading;
  const roots = document.querySelector('#remote-folder-root-picker');
  roots.disabled = b.loading || !listing;
  roots.innerHTML = `<option value="" selected disabled>磁盘 / 根目录</option>${(listing?.roots || []).map(root => `<option value="${attr(root)}">${esc(root)}</option>`).join('')}`;
  document.querySelector('#remote-folder-current').textContent = listing?.path || '连接远程主机…';
  const options = document.querySelector('#remote-folder-options');
  options.innerHTML = remoteDirectoryOptions(); options.scrollTop = 0;
  options.setAttribute('aria-busy', String(b.loading));
  document.querySelector('.remote-dropdown-hint').textContent = listing?.truncated ? '仅显示前 2000 个文件夹，可输入路径直接前往' : '单击文件夹进入下一级，列表会保持展开';
  document.querySelector('#remote-folder-selected-path').textContent = listing?.path || '尚未选择';
  document.querySelector('[data-action="remote-folder-select"]').disabled = !listing || b.loading || Boolean(b.error);
  setRemoteDropdownOpen(b.menuOpen);
  if (!b.loading && b.focusOptions) {
    b.focusOptions = false;
    (options.querySelector('button') || document.querySelector('#remote-folder-trigger')).focus({ preventScroll: true });
  }
}
function remoteFolderBrowser() {
  if (!remoteBrowser) return '';
  const b = remoteBrowser, listing = b.listing, disabled = b.loading ? 'disabled' : '';
  return `<div class="remote-browser" role="region" aria-label="远程文件夹浏览器" aria-busy="${Boolean(b.loading)}">
    <div class="remote-toolbar"><select id="remote-folder-root-picker" class="remote-root-select" aria-label="磁盘或根目录" ${!listing || b.loading ? 'disabled' : ''}><option value="" selected disabled>磁盘 / 根目录</option>${(listing?.roots || []).map(root => `<option value="${attr(root)}">${esc(root)}</option>`).join('')}</select><button type="button" class="button small" data-action="remote-folder-home" ${disabled}>主目录</button><button type="button" class="button small" data-action="remote-folder-up" data-path="${attr(listing?.parent || '')}" ${!listing?.parent || b.loading ? 'disabled' : ''}>↑ 上级</button><button type="button" class="button small" data-action="remote-folder-refresh" aria-label="刷新目录" title="刷新目录" ${disabled}>↻</button></div>
    <div class="path-row"><input id="remote-folder-path" aria-label="远程文件夹地址" placeholder="连接后将打开主目录" value="${attr(b.address || '')}" /><button type="button" class="button" data-action="remote-folder-go" ${disabled}>前往</button></div>
    <div class="remote-dropdown">
      <button type="button" id="remote-folder-trigger" class="remote-folder-trigger" data-action="remote-folder-toggle" aria-expanded="${Boolean(b.menuOpen)}" aria-controls="remote-folder-menu"><span class="remote-folder-icon" aria-hidden="true">▧</span><span id="remote-folder-current">${esc(listing?.path || '连接远程主机…')}</span><span class="remote-dropdown-arrow" aria-hidden="true">⌄</span></button>
      <div id="remote-folder-menu" class="remote-dropdown-panel" ${b.menuOpen ? '' : 'hidden'}>
        <div class="remote-dropdown-search"><input id="remote-folder-filter" aria-label="筛选当前目录中的文件夹" placeholder="筛选子文件夹…" value="${attr(b.filter || '')}" /></div>
        <ul id="remote-folder-options" class="remote-folder-options" aria-label="子文件夹" aria-live="polite" aria-busy="${Boolean(b.loading)}">${remoteDirectoryOptions()}</ul>
        <div class="remote-dropdown-hint">单击文件夹进入下一级，列表会保持展开</div>
      </div>
    </div>
    <div class="remote-selection"><small><span>当前文件夹</span><strong id="remote-folder-selected-path">${esc(listing?.path || '尚未选择')}</strong></small><button type="button" class="button accent" data-action="remote-folder-select" ${!listing || b.loading || b.error ? 'disabled' : ''}>使用当前目录</button></div>
  </div>`;
}
function projectModal() {
  const remote = projectKind === 'ssh';
  if (remote && remoteBrowser) {
    const host = data.hosts.find(host => host.id === remoteBrowser.hostId);
    return `<div class="overlay" data-overlay><div class="modal remote-browser-modal"><div class="modal-head"><div><h2>选择远程文件夹</h2><p>SSH · ${esc(host?.name || '')}</p></div><button class="modal-close" data-action="browse-remote-folder" aria-label="返回添加项目">×</button></div><div class="modal-body"><div class="field">${remoteFolderBrowser()}</div><button type="button" class="button small" data-action="browse-remote-folder">← 返回添加项目</button></div></div></div>`;
  }
  return `<div class="overlay" data-overlay><div class="modal"><div class="modal-head"><div><h2>添加项目</h2><p>选择本机文件夹，或连接一个远程 SSH 工作区</p></div><button class="modal-close" data-action="close-modal">×</button></div><div class="modal-body">
    <div class="segmented"><button class="${!remote ? 'active' : ''}" data-action="project-kind" data-kind="local">◉ 本地项目</button><button class="${remote ? 'active' : ''}" data-action="project-kind" data-kind="ssh">⌁ SSH 项目</button></div>
    <form id="project-form"><div class="field"><label>项目名称</label><input name="name" placeholder="可选，默认使用文件夹名" value="${attr(projectDraft.name)}" /></div>
    ${remote ? `<div class="field"><label>SSH 主机</label><select name="hostId" required><option value="">选择已配置的主机</option>${data.hosts.map(h => `<option value="${attr(h.id)}" ${h.id === projectDraft.hostId ? 'selected' : ''}>${esc(h.name)} · ${esc(h.hostname)}</option>`).join('')}</select><small>${data.hosts.length ? '远程主机需要安装 Claude Code 并完成登录。' : '请先在设置中添加 SSH 主机。'}</small></div>` : ''}
    <div class="field"><label>${remote ? '远程' : '本机'}项目绝对路径</label><div class="path-row"><input name="path" placeholder="${remote ? '点击浏览选择远程文件夹，或输入绝对路径' : '/Users/name/projects/my-project'}" required value="${attr(projectDraft.path)}" />${remote ? '<button type="button" class="button" data-action="browse-remote-folder">浏览…</button>' : nativeDesktop ? '<button type="button" class="button" data-action="choose-folder">浏览…</button>' : ''}</div><small>Claude Code 将在此目录运行。请只打开你信任的项目。</small></div>
    <div class="button-row" style="justify-content:flex-end"><button type="button" class="button" data-action="close-modal">取消</button><button class="button accent" type="submit">添加并打开</button></div></form></div></div></div>`;
}
function providerEditor() {
  const p = data.providers.find(p => p.id === editProvider) || {};
  return `<div class="button-row" style="margin-bottom:18px"><button class="button small" data-action="provider-back">← 返回供应商</button></div><form id="provider-form"><div class="two-col"><div class="field"><label>供应商名称</label><input name="name" value="${attr(p.name)}" placeholder="例如：自定义 API" required /></div><div class="field"><label>认证方式</label><select name="authType"><option value="apiKey" ${p.authType !== 'authToken' ? 'selected' : ''}>API Key</option><option value="authToken" ${p.authType === 'authToken' ? 'selected' : ''}>Auth Token</option></select></div></div><div class="field"><label>API Base URL</label><input name="baseUrl" value="${attr(p.baseUrl)}" placeholder="https://api.example.com" /></div><div class="field"><label>密钥</label><input type="password" name="apiKey" autocomplete="off" placeholder="${p.hasKey ? '已保存；留空表示保留原密钥' : '输入 API Key / Token'}" /><small>保存在${nativeDesktop ? '本机 Application Support/Claude Workbench' : '项目 data'} 目录的 state.json 中，文件权限为 0600；界面和会话接口不会返回密钥。</small></div><div class="field"><label>默认模型 ID</label><input name="model" value="${attr(p.model)}" placeholder="claude-sonnet-4-6 或供应商模型 ID" /></div><div class="two-col"><div class="field"><label>Haiku 模型映射</label><input name="haikuModel" value="${attr(p.haikuModel)}" placeholder="可选" /></div><div class="field"><label>Sonnet 模型映射</label><input name="sonnetModel" value="${attr(p.sonnetModel)}" placeholder="可选" /></div></div><div class="field"><label>Opus 模型映射</label><input name="opusModel" value="${attr(p.opusModel)}" placeholder="可选" /></div><div class="button-row" style="justify-content:flex-end"><button type="button" class="button" data-action="provider-back">取消</button><button type="submit" class="button accent">保存供应商</button></div></form>`;
}
function providersSettings() {
  if (editProvider !== null) return providerEditor();
  return `<div class="settings-actions"><div class="toolbar"><button class="button accent small" data-action="provider-new">＋ 添加供应商</button><button class="button small" data-action="ccswitch-import">从 CC Switch 导入</button></div></div>${data.providers.length ? data.providers.map(p => `<div class="setting-item"><div class="item-main"><strong>${esc(p.name)}${p.source === 'cc-switch' ? '<span class="tag">CC Switch</span>' : ''}</strong><small>${esc(p.baseUrl || 'Claude 官方 / 本机默认配置')} · ${esc(p.model || '默认模型')}${p.hasKey ? ' · 已保存密钥' : ''}</small></div><div class="button-row"><button class="button small" data-action="provider-edit" data-id="${attr(p.id)}">编辑</button><button class="button small" data-action="provider-delete" data-id="${attr(p.id)}">删除</button></div></div>`).join('') : '<div class="empty-list">还没有供应商。可以手动添加或从本机 CC Switch 导入。</div>'}<div class="field" style="margin-top:18px"><label>本地会话默认供应商</label><select id="default-provider"><option value="" ${!data.selectedProviderId ? 'selected' : ''}>Claude Code 当前配置</option>${data.providers.map(p => `<option value="${attr(p.id)}" ${p.id === data.selectedProviderId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select><small>新建本地会话默认使用此供应商；每个会话仍可单独切换。SSH 项目使用远端配置。</small></div>`;
}
function hostsSettings() {
  if (editHost !== null) {
    const h = data.hosts.find(host => host.id === editHost) || {};
    return `<div class="button-row" style="margin-bottom:18px"><button class="button small" data-action="host-back">← 返回 SSH 主机</button></div><form id="host-form"><div class="two-col"><div class="field"><label>显示名称</label><input name="name" placeholder="开发服务器" value="${attr(h.name || '')}" required /></div><div class="field"><label>主机名或 SSH 别名</label><input name="hostname" placeholder="dev.example.com" value="${attr(h.hostname || '')}" required /></div></div><div class="two-col"><div class="field"><label>用户名</label><input name="user" placeholder="例如：dev" value="${attr(h.user || '')}" /></div><div class="field"><label>端口</label><input name="port" type="number" min="1" max="65535" value="${attr(h.port || 22)}" /></div></div><div class="field"><label>SSH 登录密码</label><input type="password" name="password" autocomplete="new-password" placeholder="${h.hasPassword ? '已保存；留空表示保留原密码' : '留空则使用私钥或 ~/.ssh/config'}" /><small>填写后使用用户名和密码自动登录；密码保存在本机权限受限的状态文件中，不会返回到界面。${h.hasPassword ? '更换密码时直接输入新密码。' : ''}</small></div>${h.hasPassword ? '<div class="field"><label><input type="checkbox" name="clearPassword" value="true" /> 清除已保存密码，改用密钥认证</label></div>' : ''}<div class="field"><label>私钥文件路径</label><input name="identityFile" placeholder="可选，使用 ~/.ssh/config" value="${attr(h.identityFile || '')}" /><small>未配置密码时由本机 ssh 完成密钥认证。首次连接请先在终端确认主机指纹。</small></div><div class="button-row" style="justify-content:flex-end"><button type="button" class="button" data-action="host-back">取消</button><button type="submit" class="button accent">${h.id ? '保存修改' : '保存主机'}</button></div></form>`;
  }
  return `<div class="settings-actions"><button class="button accent small" data-action="host-new">＋ 添加 SSH 主机</button></div>${data.hosts.length ? data.hosts.map(h => `<div class="setting-item"><div class="item-main"><strong>${esc(h.name)}</strong><small>${esc(h.user ? h.user+'@' : '')}${esc(h.hostname)}:${esc(h.port)} · ${h.authType === 'password' ? '密码认证' : '密钥认证'}</small></div><div class="button-row"><button class="button small" data-action="host-edit" data-id="${attr(h.id)}">编辑</button><button class="button small" data-action="host-test" data-id="${attr(h.id)}">测试</button><button class="button small" data-action="host-delete" data-id="${attr(h.id)}">删除</button></div></div>`).join('') : '<div class="empty-list">尚未配置 SSH 主机。</div>'}<p class="hint">SSH 项目直接在远程目录调用远程安装的 Claude Code。远端认证与模型配置保留在远程主机。</p>`;
}
function renderSettings() {
  return `<div class="overlay" data-overlay><div class="modal wide"><div class="modal-head"><div><h2>设置</h2><p>管理 Claude Code 供应商与远程工作区</p></div><button class="modal-close" data-action="close-modal">×</button></div><div class="tabs"><button class="tab ${modalTab === 'providers' ? 'active' : ''}" data-action="settings-tab" data-tab="providers">模型供应商</button><button class="tab ${modalTab === 'hosts' ? 'active' : ''}" data-action="settings-tab" data-tab="hosts">SSH 主机</button><button class="tab ${modalTab === 'about' ? 'active' : ''}" data-action="settings-tab" data-tab="about">关于</button></div><div class="modal-body">${modalTab === 'providers' ? providersSettings() : modalTab === 'hosts' ? hostsSettings() : `<div class="setting-item"><div class="item-main"><strong>Claude Code CLI</strong><small>${esc(data.claude)}</small></div></div><p class="hint">应用仅监听本机 127.0.0.1。项目与供应商保存在${nativeDesktop ? '本机 Application Support/Claude Workbench' : '项目 data'} 目录中；从 CC Switch 导入不会修改 CC Switch 数据库。</p>`}</div></div></div>`;
}
function renderSearch() {
  return `<div class="overlay" data-overlay><div class="modal"><div class="modal-head"><div><h2>搜索会话</h2><p>在所有项目中查找会话</p></div><button class="modal-close" data-action="close-modal">×</button></div><div class="modal-body"><div class="field"><input id="search-input" placeholder="输入标题或消息内容" autofocus /></div><div id="search-results"></div></div></div></div>`;
}
function renderThreadSettings() {
  const thread=activeThread(); if(!thread)return '';
  return `<div class="overlay" data-overlay><div class="modal"><div class="modal-head"><div><h2>会话管理</h2><p>重命名或删除当前会话</p></div><button class="modal-close" data-action="close-modal">×</button></div><div class="modal-body"><form id="thread-form"><div class="field"><label>会话标题</label><input name="title" value="${attr(thread.title)}" required /></div><div class="button-row" style="justify-content:space-between"><button type="button" class="button danger" data-action="thread-delete">删除会话</button><button type="submit" class="button accent">保存标题</button></div></form></div></div></div>`;
}
function updateSearch(term='') {
  const matches = data.threads.filter(t => (t.title+' '+t.turns.map(x => x.content).join(' ')).toLowerCase().includes(term.toLowerCase())).slice(0,30);
  const el = document.querySelector('#search-results'); if (!el) return;
  el.innerHTML = matches.length ? matches.map(t => `<button class="thread-row" style="height:39px" data-action="search-open" data-id="${attr(t.id)}"><span class="thread-dot"></span><span>${esc(t.title)} <small>· ${esc(data.projects.find(p => p.id === t.projectId)?.name || '')}</small></span></button>`).join('') : '<div class="empty-list">没有匹配会话</div>';
}
function renderModal() {
  const root = document.querySelector('#modal-root'); if (!root) return;
  const focused = modal === 'diff' && document.activeElement?.closest('.diff-modal') ? document.activeElement : null;
  const focusAction = focused?.dataset.action, focusIndex = focused?.dataset.index, focusCode = focused?.classList.contains('diff-code-scroll');
  root.innerHTML = modal === 'project' ? projectModal() : modal === 'settings' ? renderSettings() : modal === 'search' ? renderSearch() : modal === 'thread' ? renderThreadSettings() : modal === 'diff' ? renderDiffDialog() : '';
  if (modal === 'search') { updateSearch(); document.querySelector('#search-input')?.focus(); }
  if (modal === 'diff' && focused) {
    const buttons = [...root.querySelectorAll('button:not([disabled])')];
    const target = focusCode ? root.querySelector('.diff-code-scroll') : buttons.find(button => button.dataset.action === focusAction && (focusIndex === undefined || button.dataset.index === focusIndex));
    const navigationFallback = focusAction === 'diff-next' ? root.querySelector('[data-action="diff-previous"]:not([disabled])') : focusAction === 'diff-previous' ? root.querySelector('[data-action="diff-next"]:not([disabled])') : null;
    (target || navigationFallback || root.querySelector('[data-action="close-diff"]'))?.focus({ preventScroll: true });
  }
}

document.addEventListener('click', async event => {
  if (remoteBrowser?.menuOpen && !event.target.closest('.remote-browser')) setRemoteDropdownOpen(false);
  const trigger = event.target.closest('[data-action]');
  if (!trigger) { if (event.target.matches('[data-overlay]')) { if (modal === 'diff') closeDiff(); else { modal = null; closeRemoteBrowser(); renderModal(); } } return; }
  const action = trigger.dataset.action, id = trigger.dataset.id;
  try {
    if (action === 'add-project') { modal='project'; projectKind='local'; projectDraft={name:'',path:'',hostId:''}; closeRemoteBrowser(); renderModal(); }
    if (action === 'close-modal') { modal=null; closeRemoteBrowser(); renderModal(); }
    if (action === 'project-kind') { captureProjectDraft(); if(projectKind!==trigger.dataset.kind)projectDraft.path=''; projectKind=trigger.dataset.kind; closeRemoteBrowser(); renderModal(); }
    if (action === 'choose-folder') { captureProjectDraft(); window.webkit.messageHandlers.native.postMessage({action:'chooseFolder'}); }
    if (action === 'browse-remote-folder') { captureProjectDraft(); if(remoteBrowser){closeRemoteBrowser();renderModal();}else await loadRemoteDirectory(projectDraft.path); }
    if (action === 'remote-folder-home') await loadRemoteDirectory('');
    if (action === 'remote-folder-open') { remoteBrowser.focusOptions=event.detail===0; await loadRemoteDirectory(trigger.dataset.path); }
    if (action === 'remote-folder-up') await loadRemoteDirectory(trigger.dataset.path);
    if (action === 'remote-folder-toggle') setRemoteDropdownOpen(!remoteBrowser.menuOpen);
    if (action === 'remote-folder-refresh') await loadRemoteDirectory(remoteBrowser.listing?.path || '', true);
    if (action === 'remote-folder-go') await loadRemoteDirectory(document.querySelector('#remote-folder-path')?.value || '');
    if (action === 'remote-folder-select' && remoteBrowser?.listing && !remoteBrowser.loading && !remoteBrowser.error) {
      captureProjectDraft(); projectDraft.path=remoteBrowser.listing.path; closeRemoteBrowser(); renderModal();
    }
    if (action === 'select-project') await selectProject(id);
    if (action === 'select-thread') { threadId=id; mobileSidebarOpen=false; localStorage.setItem('cw-thread',id); draft=''; render(); }
    if (action === 'toggle-sidebar') { mobileSidebarOpen=!mobileSidebarOpen;render(); }
    if (action === 'new-thread') await newThread();
    if (action === 'send') await send();
    if (action === 'stop') { await api(`/api/threads/${threadId}/stop`,'POST'); toast('正在停止会话'); }
    if (action === 'suggest') { const input=document.querySelector('#prompt'); if(input){ input.value=trigger.dataset.text; draft=input.value; input.focus(); } }
    if (action === 'toggle-panel') { rightOpen=!rightOpen; localStorage.setItem('cw-panel',rightOpen?'open':'closed'); render(); if(rightOpen)loadContext(); }
    if (action === 'panel-tab') { panelTab=trigger.dataset.tab; preview=null;updatePanel();if(panelTab==='changes')loadDiff(); }
    if (action === 'open-diff') openDiff(Number(trigger.dataset.index));
    if (action === 'close-diff') closeDiff();
    if (action === 'diff-previous' || action === 'diff-next') {
      const index = diffCache[projectId]?.files?.findIndex(file => file.path === diffSelection?.path);
      if (index >= 0) openDiff(index + (action === 'diff-next' ? 1 : -1));
    }
    if (action === 'refresh-diff') await loadDiff();
    if (action === 'open-file') openFile(trigger.dataset.name);
    if (action === 'close-preview') { preview=null;render(); }
    if (action === 'refresh-context') { if (panelTab === 'changes') await loadDiff(); else await loadContext(); }
    if (action === 'remove-project') { if(confirm('移除此项目及其在应用中的会话记录？项目文件不会删除。')) { await api(`/api/projects/${projectId}`,'DELETE'); projectId=null;threadId=null;localStorage.removeItem('cw-project');localStorage.removeItem('cw-thread'); render(); } }
    if (action === 'settings') { modal='settings'; editProvider=null; editHost=null; renderModal(); }
    if (action === 'thread-menu') { modal='thread';renderModal(); }
    if (action === 'thread-delete') { if(confirm('永久删除此会话在工作台中的记录？')) { await api(`/api/threads/${threadId}`,'DELETE');data.threads=data.threads.filter(t=>t.id!==threadId);modal=null;threadId=projectThreads(projectId)[0]?.id||null;if(threadId)localStorage.setItem('cw-thread',threadId);else localStorage.removeItem('cw-thread');render();if(!threadId)await newThread(); } }
    if (action === 'settings-tab') { modalTab=trigger.dataset.tab; editProvider=null; editHost=null; renderModal(); }
    if (action === 'provider-new') { editProvider='new'; renderModal(); }
    if (action === 'provider-edit') { editProvider=id; renderModal(); }
    if (action === 'provider-back') { editProvider=null; renderModal(); }
    if (action === 'provider-delete') { if(confirm('删除此供应商配置？')) { await api(`/api/providers/${id}`,'DELETE'); data.providers=data.providers.filter(p=>p.id!==id); if(data.selectedProviderId===id)data.selectedProviderId=null; renderModal(); } }
    if (action === 'ccswitch-import') { const result=await api('/api/providers/import-ccswitch','POST'); toast(`已导入 ${result.imported} 个供应商`); }
    if (action === 'host-new') { editHost='new'; renderModal(); }
    if (action === 'host-edit') { editHost=id; renderModal(); }
    if (action === 'host-back') { editHost=null; renderModal(); }
    if (action === 'host-delete') { if(confirm('删除此 SSH 主机？')) { await api(`/api/hosts/${id}`,'DELETE');data.hosts=data.hosts.filter(h=>h.id!==id);renderModal();} }
    if (action === 'host-test') { toast('正在连接远程主机…');const result=await api(`/api/hosts/${id}/test`,'POST');toast(`连接成功：${result.version}`); }
    if (action === 'search') { modal='search';renderModal(); }
    if (action === 'search-open') { const t=data.threads.find(t=>t.id===id); if(t){modal=null;projectId=t.projectId;threadId=t.id;localStorage.setItem('cw-project',projectId);localStorage.setItem('cw-thread',threadId);render();loadContext();} }
  } catch (e) { toast(e.message,true); }
});

document.addEventListener('submit', async event => {
  event.preventDefault(); const form=event.target;
  try {
    if (form.id === 'project-form') {
      const fields=Object.fromEntries(new FormData(form)); const project=await api('/api/projects','POST',{...fields,kind:projectKind});
      if(!data.projects.some(p=>p.id===project.id))data.projects.push(project); modal=null;closeRemoteBrowser();renderModal();await selectProject(project.id);toast('项目已添加');
    }
    if (form.id === 'provider-form') {
      const fields=Object.fromEntries(new FormData(form));
      if(editProvider==='new') { const p=await api('/api/providers','POST',fields);if(!data.providers.some(x=>x.id===p.id))data.providers.push(p); }
      else { const p=await api(`/api/providers/${editProvider}`,'PATCH',fields);data.providers=data.providers.map(x=>x.id===p.id?p:x); }
      editProvider=null;render();toast('供应商已保存');
    }
    if (form.id === 'host-form') {
      const fields=Object.fromEntries(new FormData(form)); fields.clearPassword=Boolean(fields.clearPassword);
      const host=editHost==='new' ? await api('/api/hosts','POST',fields) : await api(`/api/hosts/${editHost}`,'PATCH',fields);
      if(data.hosts.some(h=>h.id===host.id))data.hosts=data.hosts.map(h=>h.id===host.id?host:h);else data.hosts.push(host);
      editHost=null;render();toast('SSH 主机已保存');
    }
    if (form.id === 'thread-form') {
      const title=String(new FormData(form).get('title')||'').trim();
      const updated=await api(`/api/threads/${threadId}`,'PATCH',{title});
      data.threads=data.threads.map(t=>t.id===threadId?updated:t);modal=null;render();toast('会话已重命名');
    }
  } catch(e) { toast(e.message,true); }
});
document.addEventListener('input', event => {
  if (event.target.closest('#project-form') && ['name','path','hostId'].includes(event.target.name)) projectDraft[event.target.name]=event.target.value;
  if (event.target.id==='remote-folder-path' && remoteBrowser) remoteBrowser.address=event.target.value;
  if (event.target.id==='remote-folder-filter' && remoteBrowser) {
    remoteBrowser.filter=event.target.value;
    const options=document.querySelector('#remote-folder-options'); options.innerHTML=remoteDirectoryOptions(); options.scrollTop=0;
  }
  if (event.target.id==='prompt') draft=event.target.value;
  if (event.target.id==='search-input') updateSearch(event.target.value);
});
document.addEventListener('compositionstart', event => {
  if (event.target.id==='prompt') composerInput.compositionStart();
});
document.addEventListener('compositionend', event => {
  if (event.target.id==='prompt') { composerInput.compositionEnd(); draft=event.target.value; }
});
document.addEventListener('keyup', event => {
  if (event.target.id==='prompt') composerInput.keyup(event);
});
document.addEventListener('focusout', event => {
  if (event.target.id==='prompt') composerInput.reset();
});
window.addEventListener('blur', () => composerInput.reset());
document.addEventListener('change', async event => {
  try {
    if(event.target.matches('#project-form [name="hostId"]')) { captureProjectDraft();projectDraft.path='';closeRemoteBrowser();renderModal(); }
    if(event.target.id==='remote-folder-root-picker' && event.target.value) await loadRemoteDirectory(event.target.value);
    if (event.target.id==='default-provider') { await api('/api/providers/activate','POST',{id:event.target.value||null});data.selectedProviderId=event.target.value||null;toast('默认供应商已更新'); }
    if (['provider-select','model-select','mode-select'].includes(event.target.id)) {
      const key={ 'provider-select':'providerId','model-select':'model','mode-select':'permissionMode' }[event.target.id];
      const value=event.target.value; const updated=await api(`/api/threads/${threadId}`,'PATCH',{[key]:value});
      data.threads=data.threads.map(t=>t.id===threadId?updated:t); if(event.target.id==='provider-select')render(); toast('会话设置已更新');
    }
  }catch(e){toast(e.message,true);}
});
document.addEventListener('keydown', event => {
  const composerAction = event.target.id==='prompt' ? composerInput.keydown(event) : 'none';
  // Let the input method confirm or edit its candidate without cancelling
  // the native key event, even when Enter is also an application shortcut.
  if (composerAction==='composition' || event.isComposing || event.keyCode===229) return;
  if (composerAction==='suppress') { event.preventDefault(); return; }
  if (modal === 'diff') {
    if (event.key === 'Escape') { event.preventDefault(); closeDiff(); return; }
    if (event.key === 'Tab') {
      const focusable = [...document.querySelectorAll('.diff-modal button:not([disabled]), .diff-modal [tabindex="0"]')].filter(el => el.offsetParent !== null);
      const index = focusable.indexOf(document.activeElement), next = event.shiftKey ? index - 1 : index + 1;
      if (index < 0 || next < 0 || next >= focusable.length) { event.preventDefault(); focusable[event.shiftKey ? focusable.length - 1 : 0]?.focus(); }
    }
    return;
  }
  if (remoteBrowser && ['ArrowDown','ArrowUp','Home','End'].includes(event.key) && (event.target.closest('#remote-folder-options') || event.target.id==='remote-folder-trigger' || event.target.id==='remote-folder-filter')) {
    // Keep text-editing shortcuts available inside the search field.
    if(event.target.id==='remote-folder-filter' && ['Home','End','ArrowUp'].includes(event.key))return;
    event.preventDefault();setRemoteDropdownOpen(true);
    const options=[...document.querySelectorAll('.remote-folder-option')], index=options.indexOf(event.target.closest('.remote-folder-option'));
    const next=event.key==='Home'?0:event.key==='End'?options.length-1:event.key==='ArrowUp'?Math.max(0,index-1):Math.min(options.length-1,index+1);
    options[next]?.focus();return;
  }
  if (event.key==='Enter' && ['remote-folder-path','remote-folder-filter'].includes(event.target.id)) {
    event.preventDefault(); if(event.target.id==='remote-folder-path')loadRemoteDirectory(event.target.value); return;
  }
  if (event.key==='Escape' && modal) {
    if(remoteBrowser?.menuOpen){event.preventDefault();setRemoteDropdownOpen(false);document.querySelector('#remote-folder-trigger')?.focus();return;}
    if(remoteBrowser)closeRemoteBrowser();else modal=null;renderModal();
  }
  if ((event.metaKey || event.ctrlKey) && !event.shiftKey) {
    const key=event.key.toLowerCase();
    if (key==='o') { event.preventDefault(); modal='project';projectKind='local';projectDraft={name:'',path:'',hostId:''};closeRemoteBrowser();renderModal(); }
    if (key==='t') { event.preventDefault();newThread().catch(e=>toast(e.message,true)); }
    if (key==='k') { event.preventDefault();modal='search';renderModal(); }
    if (key===',') { event.preventDefault();modal='settings';renderModal(); }
  }
  if (composerAction==='send') { event.preventDefault();send().catch(e=>toast(e.message,true)); }
});
window.addEventListener('native-folder-selected', event => {
  const path=event.detail?.path;
  if(!path)return;
  const input=document.querySelector('#project-form [name="path"]');
  if(input){input.value=path;projectDraft.path=path;if(!document.querySelector('#project-form [name="name"]')?.value)projectDraft.name=path.split('/').filter(Boolean).at(-1)||'';}
  if(projectDraft.name){const name=document.querySelector('#project-form [name="name"]');if(name&&!name.value)name.value=projectDraft.name;}
});

async function bootstrap() {
  try {
    data=await api('/api/bootstrap');
    if(!data.projects.some(p=>p.id===projectId)) projectId=data.projects[0]?.id||null;
    if(!data.threads.some(t=>t.id===threadId&&t.projectId===projectId)) threadId=projectId?projectThreads(projectId)[0]?.id||null:null;
    render();
    if(projectId && !threadId) await selectProject(projectId);
    else if(projectId) { loadContext(); loadModels(projectId); }
    const events=new EventSource('/api/events');
    events.onmessage=event=>{
      const packet=JSON.parse(event.data);
      if(packet.type==='thread') {
        const thread=packet.value, index=data.threads.findIndex(t=>t.id===thread.id);
        if(index<0)data.threads.push(thread); else data.threads[index]=thread;
        if(thread.id===threadId)renderConversation();
        const row=document.querySelector(`.thread-row[data-id="${CSS.escape(thread.id)}"]`);
        if(row){row.querySelector('span:last-child').textContent=thread.title;row.querySelector('.thread-dot')?.classList.toggle('running',thread.status==='running');}
      }
      if(packet.type==='state') { const version=data.claude;data={...packet.value,claude:version};render(); }
    };
  } catch(e) { app.innerHTML=`<div class="welcome"><div class="welcome-card"><h1>无法启动工作台</h1><p class="hero-desc">${esc(e.message)}</p></div></div>`; }
}
bootstrap();

import path from 'node:path';
import { isRemoteAbsolutePath, isWindowsPath, windowsProjectCommand } from './remote.mjs';

export const providerEnvKeys = new Set([
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'
]);

export function safeProvider(provider) {
  return {
    id: provider.id, name: provider.name, baseUrl: provider.baseUrl || '',
    model: provider.model || '', haikuModel: provider.haikuModel || '',
    sonnetModel: provider.sonnetModel || '', opusModel: provider.opusModel || '',
    authType: provider.authType || 'apiKey', hasKey: Boolean(provider.apiKey),
    source: provider.source || 'local'
  };
}

export function providerEnvironment(provider) {
  if (!provider) return {};
  const env = {};
  if (provider.baseUrl) env.ANTHROPIC_BASE_URL = provider.baseUrl;
  if (provider.apiKey) env[provider.authType === 'authToken' ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY'] = provider.apiKey;
  else if (provider.baseUrl) env.ANTHROPIC_API_KEY = 'LOCAL_PROXY_NO_KEY';
  if (provider.model) env.ANTHROPIC_MODEL = provider.model;
  if (provider.haikuModel) env.ANTHROPIC_DEFAULT_HAIKU_MODEL = provider.haikuModel;
  if (provider.sonnetModel) env.ANTHROPIC_DEFAULT_SONNET_MODEL = provider.sonnetModel;
  if (provider.opusModel) env.ANTHROPIC_DEFAULT_OPUS_MODEL = provider.opusModel;
  return env;
}

export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function sshTarget(host) {
  const hostname = String(host.hostname || '').trim();
  const user = String(host.user || '').trim();
  const port = Number(host.port || 22);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(hostname) || hostname.startsWith('-')) throw new Error('SSH 主机名无效');
  if (user && !/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(user)) throw new Error('SSH 用户名无效');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SSH 端口无效');
  return { destination: user ? `${user}@${hostname}` : hostname, port };
}

export function safeHost(host) {
  return {
    id: host.id, name: host.name, hostname: host.hostname, user: host.user || '',
    port: host.port || 22, identityFile: host.identityFile || '',
    authType: host.authType === 'password' ? 'password' : 'key',
    hasPassword: Boolean(host.password)
  };
}

export function sshInvocation(host, command, askpassPath) {
  const { destination, port } = sshTarget(host);
  const passwordAuth = host.authType === 'password';
  if (passwordAuth && !host.password) throw new Error('SSH 登录密码未配置');
  const args = [
    '-T', '-o', `BatchMode=${passwordAuth ? 'no' : 'yes'}`,
    '-o', 'ConnectTimeout=8', '-p', String(port)
  ];
  if (passwordAuth) {
    args.push('-o', 'PubkeyAuthentication=no', '-o', 'PasswordAuthentication=yes', '-o', 'KbdInteractiveAuthentication=yes', '-o', 'PreferredAuthentications=keyboard-interactive,password', '-o', 'NumberOfPasswordPrompts=1');
  } else if (host.identityFile) {
    args.push('-i', String(host.identityFile));
  }
  args.push(destination, command);
  const env = passwordAuth ? {
    ...process.env,
    SSH_ASKPASS: askpassPath,
    SSH_ASKPASS_REQUIRE: 'force',
    CLAUDE_WORKBENCH_SSH_PASSWORD: host.password
  } : process.env;
  return { command: 'ssh', args, cwd: process.cwd(), env };
}

export function claudeInvocation(project, host, thread, provider, prompt, askpassPath) {
  const args = ['-p', '--output-format', 'stream-json', '--include-partial-messages', '--verbose'];
  if (thread.claudeSessionId) args.push('--resume', thread.claudeSessionId);
  else args.push('--session-id', thread.id);
  if (thread.permissionMode && thread.permissionMode !== 'default') args.push('--permission-mode', thread.permissionMode);
  const model = thread.model || provider?.model;
  if (model) args.push('--model', model);
  if (project.kind === 'local') {
    return { command: 'claude', args, cwd: path.resolve(project.path), env: { ...process.env, ...providerEnvironment(provider) }, input: prompt };
  }
  if (!host) throw new Error('SSH 主机不存在');
  const remotePath = String(project.path || '').trim();
  if (!isRemoteAbsolutePath(remotePath)) throw new Error('远程项目路径必须是绝对路径');
  const command = isWindowsPath(remotePath)
    ? windowsProjectCommand(remotePath, 'claude', args)
    : `cd ${shellQuote(remotePath)} && claude ${args.map(shellQuote).join(' ')}`;
  return { ...sshInvocation(host, command, askpassPath), input: prompt };
}

export function ingestClaudeEvent(turn, event, stream) {
  if (event.type === 'system' && event.session_id) stream.sessionId = event.session_id;
  if (event.type === 'stream_event') {
    const item = event.event || {};
    if (item.type === 'message_start') stream.sawDelta = false;
    if (item.type === 'content_block_delta' && item.delta?.type === 'text_delta') {
      turn.content += item.delta.text || '';
      stream.sawDelta = true;
    }
    return;
  }
  if (event.type === 'assistant') {
    const blocks = event.message?.content || [];
    if (!stream.sawDelta) turn.content += blocks.filter(b => b.type === 'text').map(b => b.text || '').join('\n');
    stream.sawDelta = false;
    for (const block of blocks) {
      if (block.type === 'tool_use') turn.activities.push({ id: block.id || crypto.randomUUID(), tool: block.name || 'Tool', input: block.input || {}, status: 'running' });
    }
    return;
  }
  if (event.type === 'user') {
    for (const block of event.message?.content || []) {
      if (block.type === 'tool_result') {
        const activity = turn.activities.find(a => a.id === block.tool_use_id);
        if (activity) {
          activity.status = block.is_error ? 'error' : 'done';
          activity.output = (typeof block.content === 'string' ? block.content : JSON.stringify(block.content || '')).slice(0, 20000);
        }
      }
    }
    return;
  }
  if (event.type === 'result') {
    if (event.session_id) stream.sessionId = event.session_id;
    if (event.is_error) turn.error = event.result || 'Claude Code 执行失败';
    if (!turn.content && event.result && !event.is_error) turn.content = event.result;
    turn.costUsd = event.total_cost_usd;
    turn.durationMs = event.duration_ms;
  }
}

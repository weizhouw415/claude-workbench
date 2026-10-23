import path from 'node:path';

export function isWindowsPath(value) {
  return /^[a-z]:[\\/]/i.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value);
}

export function isRemoteAbsolutePath(value) {
  return typeof value === 'string' && !value.includes('\0') && (value.startsWith('/') || isWindowsPath(value));
}

// The shell sees only a fixed Node expression and base64, on POSIX, cmd.exe and PowerShell.
export function remoteNodeCommand(program, input) {
  const source = `Promise.resolve((${program.toString()})(${JSON.stringify(input)})).catch(error=>{console.error(error.message);process.exitCode=1})`;
  const encoded = Buffer.from(source, 'utf8').toString('base64');
  return `node -e "eval(Buffer.from('${encoded}','base64').toString('utf8'))"`;
}

export function windowsProjectCommand(projectPath, command, args) {
  const literal = value => `'${String(value).replaceAll("'", "''")}'`;
  const script = `$ErrorActionPreference='Stop'; Set-Location -LiteralPath ${literal(projectPath)}; & ${literal(command)} ${args.map(literal).join(' ')}; exit $LASTEXITCODE`;
  return `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;
}

export function remoteDirectoryCommand(requestedPath = '') {
  return remoteNodeCommand(async ({ requestedPath }) => {
    const fs = require('node:fs');
    const path = require('node:path');
    const os = require('node:os');
    const home = os.homedir();
    const requested = requestedPath || home;
    if (!path.isAbsolute(requested)) throw new Error('请输入远程文件夹的绝对路径');
    const current = await fs.promises.realpath(requested);
    if (!(await fs.promises.stat(current)).isDirectory()) throw new Error('所选路径不是文件夹');
    const entries = await fs.promises.readdir(current, { withFileTypes: true });
    const folders = [];
    for (const entry of entries) {
      let directory = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try { directory = (await fs.promises.stat(path.join(current, entry.name))).isDirectory(); } catch {}
      }
      if (directory) folders.push({ name: entry.name, path: path.join(current, entry.name) });
    }
    folders.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
    const roots = os.platform() === 'win32'
      ? 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(drive => drive + ':\\').filter(root => fs.existsSync(root))
      : ['/'];
    const parent = path.dirname(current);
    console.log(JSON.stringify({ path: current, parent: parent === current ? null : parent, home, roots, folders: folders.slice(0, 2000), truncated: folders.length > 2000 }));
  }, { requestedPath });
}

export function remotePathName(projectPath) {
  return (isWindowsPath(projectPath) ? path.win32 : path.posix).basename(projectPath);
}

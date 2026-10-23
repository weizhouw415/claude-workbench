import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isRemoteAbsolutePath, remoteDirectoryCommand, remotePathName } from '../server/remote.mjs';
import { claudeInvocation } from '../server/core.mjs';

const execute = promisify(execFile);

test('directory browser lists folders and symlinks without interpreting names as shell code', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-folders-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const unusual = `中文 a'b "quoted" $HOME; &`;
  await fs.mkdir(path.join(root, unusual));
  await fs.mkdir(path.join(root, '.hidden'));
  await fs.writeFile(path.join(root, 'file.txt'), 'not a directory');
  await fs.symlink(path.join(root, unusual), path.join(root, 'linked-folder'));
  const { stdout } = await execute('/bin/sh', ['-c', remoteDirectoryCommand(root)]);
  const result = JSON.parse(stdout);
  assert.deepEqual(result.folders.map(folder => folder.name).sort(), ['.hidden', 'linked-folder', unusual].sort());
  assert.equal(result.path, await fs.realpath(root));
  assert.equal(result.parent, path.dirname(result.path));
  assert.equal(result.folders.find(folder => folder.name === unusual).path, path.join(result.path, unusual));
  const nested = JSON.parse((await execute('/bin/sh', ['-c', remoteDirectoryCommand(path.join(root, unusual))])).stdout);
  assert.equal(nested.path, path.join(result.path, unusual));
  assert.deepEqual(nested.folders, []);
  await assert.rejects(execute('/bin/sh', ['-c', remoteDirectoryCommand('relative/path')]), /绝对路径/);
  await assert.rejects(execute('/bin/sh', ['-c', remoteDirectoryCommand(path.join(root, 'file.txt'))]), /不是文件夹/);
});

test('Windows browser opens the user home and returns drive roots and native paths', async () => {
  let output;
  const fakeFs = {
    promises: {
      realpath: async value => value,
      stat: async () => ({ isDirectory: () => true }),
      readdir: async () => [{ name: '项目 folder', isDirectory: () => true, isSymbolicLink: () => false }]
    },
    existsSync: value => ['C:\\', 'D:\\'].includes(value)
  };
  const modules = { 'node:fs': fakeFs, 'node:path': path.win32, 'node:os': { homedir: () => 'C:\\Users\\dev', platform: () => 'win32' } };
  const command = remoteDirectoryCommand();
  await vm.runInNewContext(command.slice('node -e "'.length, -1), {
    Buffer, require: name => modules[name], console: { log: value => { output = value; }, error: error => { throw new Error(error); } }, process: {}
  });
  const result = JSON.parse(output);
  assert.equal(result.path, 'C:\\Users\\dev');
  assert.equal(result.parent, 'C:\\Users');
  assert.deepEqual(result.roots, ['C:\\', 'D:\\']);
  assert.equal(result.folders[0].path, 'C:\\Users\\dev\\项目 folder');
});

test('Windows project paths are accepted and escaped for remote execution', () => {
  assert.ok(isRemoteAbsolutePath('C:\\Users\\dev\\project'));
  assert.ok(isRemoteAbsolutePath('D:/Projects/project'));
  assert.ok(isRemoteAbsolutePath('\\\\server\\share\\project'));
  assert.ok(isRemoteAbsolutePath('/home/dev/project'));
  assert.equal(isRemoteAbsolutePath('C:relative'), false);
  assert.equal(isRemoteAbsolutePath('relative/path'), false);
  assert.equal(isRemoteAbsolutePath('/bad\0path'), false);
  assert.equal(remotePathName('C:\\Users\\dev\\项目 folder'), '项目 folder');
  const invocation = claudeInvocation({ kind: 'ssh', path: "C:\\Users\\O'Brien\\项目" }, { hostname: 'windows.test' }, { id: 'session-id' }, null, 'hello');
  const command = invocation.args.at(-1);
  assert.match(command, /^powershell.exe /);
  const script = Buffer.from(command.split(' ').at(-1), 'base64').toString('utf16le');
  assert.ok(script.includes("Set-Location -LiteralPath 'C:\\Users\\O''Brien\\项目'"));
  assert.ok(script.includes("& 'claude' '-p'"));
  assert.equal(invocation.input, 'hello');
});

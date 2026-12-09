import {test} from 'node:test';
import assert from 'node:assert/strict';

test('Codex CLI：Windows 桌面 exe、npm cmd 和显式 JS 路径均不经 shell',async()=>{
 const {resolveCodexCommand}=await import('../../lib/adapters/codex/cli.js');
 const node='C:\\node\\node.exe';const args=['app-server','--listen','stdio://'];
 const bin='C:\\npm 中文目录';const js=bin+'\\node_modules\\@openai\\codex\\bin\\codex.js';
 const existsFile=p=>[bin+'\\codex.cmd',js].includes(p);
 assert.deepEqual(resolveCodexCommand({platform:'win32',nodePath:node,env:{Path:bin},existsFile}),{command:node,args:[js,...args]});
 assert.deepEqual(resolveCodexCommand({platform:'win32',nodePath:node,env:{DSH_CODEX_BIN:bin+'\\codex.cmd'},existsFile}),{command:node,args:[js,...args]});
 assert.deepEqual(resolveCodexCommand({platform:'win32',nodePath:node,cliPath:js,env:{},existsFile}),{command:node,args:[js,...args]});
 const exe='C:\\Codex\\codex.exe';
 assert.deepEqual(resolveCodexCommand({platform:'win32',nodePath:node,env:{PATH:'C:\\Codex'},existsFile:p=>p===exe}),{command:exe,args});
 assert.throws(()=>resolveCodexCommand({platform:'win32',cliPath:bin+'\\codex.cmd',env:{},existsFile:()=>false}),/Codex/);
 assert.deepEqual(resolveCodexCommand({platform:'darwin',env:{},existsFile:()=>false}),{command:'codex',args});
});

test('Codex CLI：回退扫描常见 npm 全局目录、识别标准 npm ps1 shim 与桌面端标记', async () => {
  const { resolveCodexCommand, resolveCodexNpmShimPaths, isNpmCodexPsShim, detectCodexDesktop } = await import('../../lib/adapters/codex/cli.js');
  const node = 'C:\\node\\node.exe';
  const appDataNpm = 'C:\\Users\\demo\\AppData\\Roaming\\npm';
  const cmd = appDataNpm + '\\codex.cmd';
  const ps1 = appDataNpm + '\\codex.ps1';
  const js = appDataNpm + '\\node_modules\\@openai\\codex\\bin\\codex.js';
  const existsWin = (p) => [cmd, ps1, js].includes(p);
  assert.deepEqual(
    resolveCodexCommand({ platform: 'win32', nodePath: node, env: { APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' }, existsFile: existsWin }),
    { command: node, args: [js, 'app-server', '--listen', 'stdio://'] },
  );
  assert.deepEqual(
    resolveCodexNpmShimPaths({ platform: 'win32', env: { APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' }, existsFile: existsWin }),
    { dir: appDataNpm, cmdPath: cmd, ps1Path: ps1, jsPath: js },
  );
  assert.deepEqual(
    resolveCodexCommand({ platform: 'darwin', env: {}, homeDir: '/Users/demo', existsFile: (p) => p === '/opt/homebrew/bin/codex' }),
    { command: '/opt/homebrew/bin/codex', args: ['app-server', '--listen', 'stdio://'] },
  );
  assert.equal(isNpmCodexPsShim('#!/usr/bin/env pwsh\n$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n& node "$basedir/node_modules/@openai/codex/bin/codex.js" $args\n'), true);
  assert.equal(isNpmCodexPsShim('Write-Host "custom script"\n'), false);
  assert.equal(detectCodexDesktop({ platform: 'darwin', homeDir: '/Users/demo', env: {}, existsFile: (p) => p === '/Users/demo/.codex/config.toml' }), true);
  assert.equal(detectCodexDesktop({ platform: 'darwin', homeDir: '/Users/demo', env: {}, existsFile: () => false }), false);
});

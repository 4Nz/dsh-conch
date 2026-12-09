import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { win32, posix } from 'node:path';
import { AdapterError } from '../types.js';
import { resolveNodeExecutable } from '../../services/node-runtime.js';

interface CliOptions {
  cliPath?: string; cliArgs?: string[];
  env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; nodePath?: string;
  homeDir?: string;
  npmPrefix?: string | null;
  existsFile?: (path: string) => boolean;
}

const defaultExistsFile = (path: string) => {
  try { return statSync(path).isFile(); } catch { return false; }
};

function splitPathDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const pathValue = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
  const sep = platform === 'win32' ? ';' : ':';
  return pathValue.split(sep).filter(Boolean).map((d) => d.replace(/^"(.*)"$/, '$1'));
}

export function codexFallbackDirs({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  npmPrefix,
}: Pick<CliOptions, 'env' | 'platform' | 'homeDir' | 'npmPrefix'> = {}): string[] {
  const dirs: string[] = [];
  if (platform === 'win32') {
    if (npmPrefix?.trim()) dirs.push(npmPrefix.trim());
    if (env.APPDATA?.trim()) dirs.push(win32.join(env.APPDATA.trim(), 'npm'));
    dirs.push(win32.join(homeDir, 'AppData', 'Roaming', 'npm'));
  } else {
    if (npmPrefix?.trim()) dirs.push(posix.join(npmPrefix.trim(), 'bin'));
    dirs.push(
      posix.join(homeDir, '.local', 'bin'),
      posix.join(homeDir, '.npm-global', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
    );
  }
  return [...new Set(dirs)];
}

export function resolveCodexCommand({ cliPath, cliArgs, env = process.env, platform = process.platform, nodePath,
  homeDir = homedir(),
  npmPrefix,
  existsFile = defaultExistsFile,
}: CliOptions = {}): { command: string; args: string[] } {
  const resolvedNode = nodePath ?? resolveNodeExecutable({ env, platform, existsFile });
  const args = cliArgs ?? ['app-server', '--listen', 'stdio://'];
  const paths = platform === 'win32' ? win32 : posix;
  const specified = cliPath ?? env.DSH_CODEX_BIN;
  const wrap = (command: string) => {
    if (/\.[cm]?js$/i.test(command)) return { command: resolvedNode, args: [command, ...args] };
    if (/\.(cmd|ps1|bat)$/i.test(command)) {
      const entry = paths.join(paths.dirname(command), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      if (!/^codex\.(cmd|ps1)$/i.test(paths.basename(command)) || !existsFile(entry))
        throw new AdapterError('unavailable', '无法解析 Codex 启动脚本，请将 DSH_CODEX_BIN 指向官方 codex.exe 或 codex.js');
      return { command: resolvedNode, args: [entry, ...args] };
    }
    return { command, args };
  };
  if (platform !== 'win32') {
    if (specified && (specified.includes('/') || specified.includes('\\'))) return wrap(specified);
    const command = specified ?? 'codex';
    if (command === 'codex') {
      for (const directory of [...splitPathDirs(env, platform), ...codexFallbackDirs({ env, platform, homeDir, npmPrefix })]) {
        const file = posix.join(directory, 'codex');
        if (existsFile(file)) return wrap(file);
      }
    }
    return wrap(command);
  }
  const command = specified ?? 'codex';
  if (paths.isAbsolute(command) || command.includes('/') || command.includes('\\')) return wrap(command);
  const names = /\.[a-z0-9]+$/i.test(command) ? [command] : [`${command}.exe`, `${command}.cmd`, `${command}.ps1`];
  for (const directory of [...splitPathDirs(env, platform), ...codexFallbackDirs({ env, platform, homeDir, npmPrefix })]) {
    for (const name of names) {
      const file = paths.join(directory, name);
      if (existsFile(file)) return wrap(file);
    }
  }
  return wrap(command);
}

export interface CodexNpmShimLocation {
  dir: string;
  cmdPath: string | null;
  ps1Path: string | null;
  jsPath: string | null;
}

export function resolveCodexNpmShimPaths({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  npmPrefix,
  existsFile = defaultExistsFile,
}: Pick<CliOptions, 'env' | 'platform' | 'homeDir' | 'npmPrefix' | 'existsFile'> = {}): CodexNpmShimLocation | null {
  if (platform !== 'win32') return null;
  const dirs = [...splitPathDirs(env, platform), ...codexFallbackDirs({ env, platform, homeDir, npmPrefix })];
  for (const dir of [...new Set(dirs)]) {
    const joinDir = dir.startsWith('/') && !dir.includes('\\') ? posix.join : win32.join;
    const cmdPath = joinDir(dir, 'codex.cmd');
    const ps1Path = joinDir(dir, 'codex.ps1');
    const jsPath = joinDir(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    const hasCmd = existsFile(cmdPath);
    const hasPs1 = existsFile(ps1Path);
    if (hasCmd) {
      return {
        dir,
        cmdPath,
        ps1Path: hasPs1 ? ps1Path : null,
        jsPath: existsFile(jsPath) ? jsPath : null,
      };
    }
  }
  return null;
}

export function isNpmCodexPsShim(content: string): boolean {
  return (
    /node_modules[\\/]+@openai[\\/]+codex[\\/]+bin[\\/]+codex\.js/i.test(content) &&
    (/MyInvocation\.MyCommand\.Definition/i.test(content) || /^#!\/usr\/bin\/env\s+pwsh/m.test(content))
  );
}

export function detectCodexDesktop({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  existsFile = defaultExistsFile,
}: Pick<CliOptions, 'env' | 'platform' | 'homeDir' | 'existsFile'> = {}): boolean {
  const paths = platform === 'win32' ? win32 : posix;
  const codexHome = env.CODEX_HOME?.trim() || paths.join(homeDir, '.codex');
  const markers = [
    paths.join(codexHome, 'config.toml'),
    paths.join(codexHome, 'auth.json'),
    paths.join(codexHome, '.codex-global-state.json'),
    ...(platform === 'darwin'
      ? [
          '/Applications/Codex.app/Contents/Resources/codex',
          posix.join(homeDir, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'),
        ]
      : []),
  ];
  return markers.some((file) => existsFile(file));
}

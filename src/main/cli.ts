import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { AgentKind, CliProbe } from '../shared/diagnostics'

const execute = promisify(execFile)
export const packages = {
  codex: { name: '@openai/codex', bins: ['bin/codex.js'] },
  claude: { name: '@anthropic-ai/claude-code', bins: ['bin/claude.exe', 'cli.js'] },
} as const

async function isFile(path: string) {
  return (await stat(path).catch(() => null))?.isFile() === true
}

export function pathDirectories(pathValue: string): string[] {
  return [...new Set(pathValue.split(delimiter).map((part) => part.trim().replace(/^"(.*)"$/, '$1')).filter(isAbsolute))]
}

export interface Launcher { executable: string; args: string[]; path: string; npmPrefix?: string }

async function npmLauncher(kind: AgentKind, shim: string, directories: string[]): Promise<Launcher | undefined> {
  const spec = packages[kind]
  const base = join(dirname(shim), 'node_modules', spec.name)
  const manifestPath = join(base, 'package.json')
  try {
    if (!(await isFile(manifestPath)) || (await stat(manifestPath)).size > 65_536) return
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    const bin: unknown = manifest.bin?.[kind]
    if (manifest.name !== spec.name || typeof bin !== 'string' || !(spec.bins as readonly string[]).includes(bin)) return
    const path = join(base, bin)
    if (!(await isFile(path))) return
    const npmPrefix = dirname(shim)
    if (path.endsWith('.exe')) return { executable: path, args: [], path, npmPrefix }
    for (const directory of [dirname(shim), ...directories]) {
      const node = join(directory, 'node.exe')
      if (await isFile(node)) return { executable: node, args: [path], path, npmPrefix }
    }
  } catch {
    // An incomplete or unreadable npm installation is not a launchable entry.
  }
}

export async function findLauncher(kind: AgentKind, directories: string[]): Promise<Launcher | { unsupportedPath: string } | undefined> {
  let unsupportedPath: string | undefined
  for (const directory of directories) {
    const native = join(directory, `${kind}.exe`)
    if (await isFile(native)) return { executable: native, args: [], path: native }
    const shim = join(directory, `${kind}.cmd`)
    if (await isFile(shim)) {
      const launcher = await npmLauncher(kind, shim, directories)
      if (launcher) return launcher
      unsupportedPath ??= shim
    }
  }
  if (unsupportedPath) return { unsupportedPath }
}

export function parseVersion(output: string): string | undefined {
  // Display only the version token, never arbitrary process output.
  return output.match(/^(?:(?:codex-cli|claude-code)\s+)?v?(\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?)(?=\s|$)/im)?.[1]
}

export function probeEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const name of ['PATH', 'PATHEXT', 'SystemRoot', 'windir', 'ComSpec', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP']) {
    if (process.env[name] !== undefined) env[name] = process.env[name]
  }
  return env
}

export async function locateCli(kind: AgentKind) {
  const home = homedir()
  const directories = pathDirectories(process.env.PATH ?? '')
  if (isAbsolute(home)) directories.push(join(home, '.local', 'bin'))
  const appData = process.env.APPDATA
  if (appData && isAbsolute(appData)) directories.push(join(appData, 'npm'))
  return findLauncher(kind, directories)
}

// Launch the native process directly so shutdown never targets an npm shim
// and leaves the actual App Server running in the background.
export async function findCodexServerLauncher(): Promise<Launcher | undefined> {
  const launcher = await locateCli('codex')
  if (!launcher || 'unsupportedPath' in launcher) return
  if (launcher.args.length === 0) return launcher
  if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch)) return
  const triple = `${process.arch === 'x64' ? 'x86_64' : 'aarch64'}-pc-windows-msvc`
  const packageName = `@openai/codex-win32-${process.arch}`
  let vendor = join(dirname(dirname(launcher.path)), 'vendor')
  try {
    const manifestPath = createRequire(launcher.path).resolve(`${packageName}/package.json`)
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    // npm can name platform aliases as @openai/codex in their manifest.
    if (manifest.name !== packageName && manifest.name !== '@openai/codex') return
    vendor = join(dirname(manifestPath), 'vendor')
  } catch {
    // Older distributions include the binary under the main package instead.
  }
  const path = join(vendor, triple, 'bin', 'codex.exe')
  if (await isFile(path)) return { executable: path, args: [], path }
}

export async function probeCli(kind: AgentKind): Promise<CliProbe> {
  const home = homedir()
  const launcher = await locateCli(kind)
  if (!launcher) return { kind, status: 'missing' }
  if ('unsupportedPath' in launcher) return { kind, status: 'unsupported', path: launcher.unsupportedPath }

  const { executable, args, path } = launcher
  try {
    const { stdout, stderr } = await execute(executable, [...args, '--version'], {
      shell: false, windowsHide: true, cwd: home, timeout: 5_000, maxBuffer: 8_192, env: probeEnvironment(),
    })
    const version = parseVersion(stdout) ?? parseVersion(stderr)
    if (version) return { kind, status: 'ready', version, path, npmPrefix: launcher.npmPrefix }
  } catch {
    // Do not log subprocess arguments, environment, or raw stdout/stderr.
  }
  return { kind, status: 'error', path }
}

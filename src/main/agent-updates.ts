import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { promisify } from 'node:util'
import { compareVersions } from 'compare-versions'
import type { AgentKind, CliProbe } from '../shared/diagnostics'
import type { AgentUpdate } from '../shared/updates'
import { packages, pathDirectories, probeCli, probeEnvironment } from './cli'

const execute = promisify(execFile)
export const registry = 'https://registry.npmjs.org/'
type Ready = Extract<CliProbe, { status: 'ready' }>
type FetchMetadata = (url: string) => Promise<unknown>

export function readLatest(kind: AgentKind, metadata: unknown): string {
  const data = metadata as { name?: unknown; version?: unknown } | null
  if (data?.name !== packages[kind].name || typeof data.version !== 'string' ||
    !/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(data.version)) throw new Error('Invalid npm metadata')
  return data.version
}

export async function checkAgent(probe: CliProbe, fetchMetadata: FetchMetadata): Promise<AgentUpdate> {
  if (probe.status === 'missing') return { message: '未检测到此 CLI' }
  if (probe.status !== 'ready') return { error: true, message: '无法读取版本，请查看环境诊断。' }
  const local = { current: probe.version, npm: !!probe.npmPrefix }
  try {
    const name = packages[probe.kind].name.replace('/', '%2f')
    const latest = readLatest(probe.kind, await fetchMetadata(`${registry}${name}/latest`))
    const available = compareVersions(latest, probe.version) > 0
    const message = !available ? '无需更新' : probe.npmPrefix ? '可更新' : '请使用原安装渠道更新'
    return { ...local, latest, available, message }
  } catch {
    return { ...local, error: true, message: '未能检查版本，请检查网络或系统代理。' }
  }
}

// Never execute a .cmd shim or accept a command, prefix or package from the renderer.
async function findNpm(prefix: string) {
  const env = probeEnvironment()
  if (process.env.npm_config_prefix) env.npm_config_prefix = process.env.npm_config_prefix
  for (const dir of pathDirectories(env.PATH ?? '')) {
    const node = join(dir, 'node.exe')
    const cli = join(dir, 'node_modules/npm/bin/npm-cli.js')
    if (!(await stat(node).catch(() => null))?.isFile() || !(await stat(cli).catch(() => null))?.isFile()) continue
    const options = { cwd: homedir(), shell: false, windowsHide: true, env }
    const { stdout } = await execute(node, [cli, 'prefix', '--global'], { ...options, timeout: 10_000 })
    const actual = stdout.trim()
    if (!isAbsolute(actual) || relative(actual, prefix) !== '') return
    return { node, cli, options }
  }
}

export async function installAgent(probe: Ready, state: AgentUpdate, proxy: string,
  confirm: (detail: string) => Promise<boolean>, disconnect: () => void): Promise<AgentUpdate> {
  const { kind, npmPrefix } = probe
  if (!npmPrefix || !state.available || !state.latest) return state
  const npm = await findNpm(npmPrefix).catch(() => undefined)
  if (!npm) return { ...state, error: true, message: '未找到匹配此安装目录的全局 npm，请检查 Node.js 和 PATH。' }
  const name = packages[kind].name
  const target = `${name}@${state.latest}`
  if (!await confirm(`将通过 npm 全局安装 ${target}，替换 v${probe.version}。\n\n目录：${npmPrefix}\n\n其他使用此 CLI 的应用也会受影响。请关闭外部 CLI，更新后重新打开会话。`)) return state
  const before = await probeCli(kind)
  if (before.status !== 'ready' || before.path !== probe.path || before.version !== probe.version || before.npmPrefix !== npmPrefix) {
    return { error: true, message: '本机安装已变化，请重新检查。' }
  }
  if (/^https?:\/\//.test(proxy)) npm.options.env.npm_config_https_proxy = proxy
  disconnect()
  try {
    await execute(npm.node, [npm.cli, 'install', '--global', '--prefix', npmPrefix, `--registry=${registry}`,
      `--${name.split('/')[0]}:registry=${registry}`, '--no-audit', '--no-fund', '--fetch-retries=1', target],
    { ...npm.options, timeout: 300_000, maxBuffer: 1024 * 1024 })
  } catch {
    // npm output may include private config. Only report the verified local result below.
  }
  const after = await probeCli(kind)
  if (after.status !== 'ready' || after.npmPrefix !== npmPrefix) {
    return { error: true, message: '更新后无法确认安装，请查看环境诊断。' }
  }
  if (after.version !== state.latest) {
    return { current: after.version, npm: true, error: true, message: '未更新到目标版本，请检查网络、权限及文件占用后重新检查。' }
  }
  return { current: after.version, latest: state.latest, npm: true, message: '更新成功，请重新打开会话。' }
}

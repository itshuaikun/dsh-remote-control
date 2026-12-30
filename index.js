/**
 * dsh-remote-control — Host half.
 *
 * Exposes owner-only HTTP routes under /dsh-remote/* that manage the
 * Cloudflare Tunnel user service and the anti-sleep transient unit used for
 * remote access to DeepSeek Harness Desktop.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile } from 'node:fs/promises'
import { renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const exec = promisify(execFile)
const HOME = homedir()
const CF_CONFIG = join(HOME, '.cloudflared', 'config.yml')
const DESKTOP_LOG = join(HOME, '.dsh', 'logs', 'dsh-desktop.log')
const LOGIN_URL_FILE = join(HOME, '.dsh', 'remote-login-url')
const TUNNEL_UNIT = 'dsh-remote-tunnel.service'
const LOGIN_UNIT = 'dsh-remote-login.service'
const INHIBIT_UNIT = 'dsh-remote-inhibit'

export const name = 'dsh-remote-control'
export const inject = ['webServer']

async function systemctlActive(unit) {
  try {
    const { stdout } = await exec('systemctl', ['--user', 'is-active', unit], { timeout: 5000 })
    return stdout.trim() === 'active'
  } catch {
    return false
  }
}

async function systemctl(args) {
  return exec('systemctl', ['--user', ...args], { timeout: 20000 })
}

async function readCloudflareHost() {
  try {
    const text = await readFile(CF_CONFIG, 'utf8')
    const tunnel = text.match(/^\s*tunnel:\s*(\S+)/m)?.[1] ?? null
    const host = text.match(/^\s*-\s*hostname:\s*(\S+)/m)?.[1] ?? null
    return { configured: Boolean(tunnel && host), host, tunnel }
  } catch {
    return { configured: false, host: null, tunnel: null }
  }
}

async function hasCurrentToken() {
  try {
    const text = await readFile(DESKTOP_LOG, 'utf8')
    return /dsh web: https?:\/\/\S+/.test(text)
  } catch {
    return false
  }
}

async function startInhibit() {
  if (await systemctlActive(INHIBIT_UNIT)) return
  const common = ['--what=sleep:handle-lid-switch', '--mode=block', '--who=dsh-remote', '--why=DSH 远程模式', 'sleep', 'infinity']
  try {
    await exec('kde-inhibit', ['--version'], { timeout: 2000 })
    await exec('systemd-run', ['--user', '--quiet', '--unit=' + INHIBIT_UNIT,
      'kde-inhibit', '--power', 'systemd-inhibit', ...common], { timeout: 10000 })
  } catch {
    await exec('systemd-run', ['--user', '--quiet', '--unit=' + INHIBIT_UNIT,
      'systemd-inhibit', ...common], { timeout: 10000 })
  }
}

async function stopInhibit() {
  try { await systemctl(['stop', INHIBIT_UNIT]) } catch { /* already stopped */ }
}

async function status() {
  const cf = await readCloudflareHost()
  const [tunnelActive, loginActive, inhibitActive, tokenAvailable] = await Promise.all([
    systemctlActive(TUNNEL_UNIT),
    systemctlActive(LOGIN_UNIT),
    systemctlActive(INHIBIT_UNIT),
    hasCurrentToken(),
  ])
  const publicUrl = cf.host ? `https://${cf.host}/` : null
  return {
    configured: cf.configured,
    host: cf.host,
    tunnel: cf.tunnel,
    publicUrl,
    stableUrl: cf.host ? `https://${cf.host}/go` : null,
    enabled: tunnelActive,
    tunnelActive,
    loginActive,
    inhibitActive,
    tokenAvailable,
    hostPort: '127.0.0.1:3080',
  }
}

async function enable() {
  const cf = await readCloudflareHost()
  if (!cf.configured) throw new Error('Cloudflare 隧道未配置，请先运行 dsh-remote login')
  try { await systemctl(['start', LOGIN_UNIT]) } catch { /* optional helper */ }
  await systemctl(['start', TUNNEL_UNIT])
  await startInhibit()
}

async function disable() {
  try { await systemctl(['stop', TUNNEL_UNIT]) } catch { /* already stopped */ }
  try { await systemctl(['stop', LOGIN_UNIT]) } catch { /* already stopped */ }
  await stopInhibit()
}

function sendJson(res, statusCode, body) {
  const data = JSON.stringify(body)
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(data),
  })
  res.end(data)
}

function ownerOnly(handler) {
  return async (req, res, peer) => {
    if (peer?.principal?.kind !== 'owner') {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('forbidden')
      return
    }
    try {
      await handler(req, res)
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  }
}

export function apply(ctx) {
  // Persist the current launch-token URL for the /go helper. This works even
  // when an in-app update relaunches Desktop without preserving stdout.
  ctx.on('webserver/entry-url', (baseUrl, entries) => {
    queueMicrotask(() => {
      const entry = entries.find((candidate) => {
        try {
          const url = new URL(candidate.url)
          const root = new URL(baseUrl)
          return candidate.label === 'dsh web'
            && url.origin === root.origin
            && url.pathname === root.pathname
            && url.searchParams.getAll('token').length === 1
            && Boolean(url.searchParams.get('token'))
        } catch {
          return false
        }
      })
      if (!entry) return
      try {
        const tmp = LOGIN_URL_FILE + '.tmp'
        writeFileSync(tmp, entry.url + '\n', { mode: 0o600 })
        renameSync(tmp, LOGIN_URL_FILE)
      } catch {
        // The helper falls back to the Desktop log if this write fails.
      }
    })
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-remote/status',
    auth: 'required',
    handler: ownerOnly(async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD' })
        res.end()
        return
      }
      sendJson(res, 200, await status())
    }),
  }), 'dsh-remote-control: status route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-remote/enable',
    auth: 'required',
    handler: ownerOnly(async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      await enable()
      sendJson(res, 200, await status())
    }),
  }), 'dsh-remote-control: enable route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/dsh-remote/disable',
    auth: 'required',
    handler: ownerOnly(async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      await disable()
      sendJson(res, 200, await status())
    }),
  }), 'dsh-remote-control: disable route')
}

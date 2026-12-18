import { execFile } from 'node:child_process'
import { Agent } from 'node:https'
import { promisify } from 'node:util'
import { get_config } from '#utils/index'

const runFile = promisify(execFile)
let windowsProxy: Promise<string | undefined> | undefined

async function readWindowsProxy() {
  const script = `
    $uri = [uri]'https://thumb-g1.toomics.com/'
    $proxy = [Net.Http.HttpClient]::DefaultProxy
    if (-not $proxy) { $proxy = [Net.WebRequest]::GetSystemWebProxy() }
    if ($proxy -and -not $proxy.IsBypassed($uri)) { $proxy.GetProxy($uri).AbsoluteUri }
  `
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  for (const shell of ['pwsh.exe', 'powershell.exe']) {
    try {
      const { stdout } = await runFile(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        windowsHide: true, timeout: 2500, maxBuffer: 4096,
      })
      return stdout.trim() || undefined
    } catch {
      // 某些 Windows 环境只安装了其中一个 PowerShell 版本。
    }
  }
}

export async function createToomicsMetadataAgent() {
  const configured = get_config()?.proxy
  let proxy = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY
  let bypass = process.env.no_proxy || process.env.NO_PROXY
  if (configured?.enable && configured.server) {
    const address = new URL(configured.server.includes('://') ? configured.server : `http://${configured.server}`)
    if (!['http:', 'https:'].includes(address.protocol)) throw new Error('封面 HTTP 客户端不支持当前代理协议')
    if (configured.username) {
      address.username = configured.username
      address.password = configured.password || ''
    }
    proxy = address.href
    bypass = undefined
  } else if (!proxy && process.platform === 'win32') {
    windowsProxy ??= readWindowsProxy()
    proxy = await windowsProxy
  }

  // Node 22.21+ 和 24.5+ 可用 Agent 自身的 HTTPS CONNECT 代理及连接池。
  const options = {
    keepAlive: true,
    maxSockets: 2,
    proxyEnv: proxy ? { HTTPS_PROXY: proxy, NO_PROXY: bypass } : undefined,
  }
  return new Agent(options)
}

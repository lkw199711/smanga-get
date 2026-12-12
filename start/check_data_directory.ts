import { execFile } from 'node:child_process'
import path from 'node:path'

// 在独立进程中检查：网络盘上的同步文件操作可能无限等待，不能仅用 Promise 超时。
const probe = `
const fs = require('node:fs')
const path = require('node:path')
const root = process.argv[1]
let temporaryDirectory
try {
  if (!fs.statSync(root).isDirectory()) throw new Error('DATA_DIR 不是目录')
  const directory = path.join(root, 'data')
  fs.mkdirSync(directory, { recursive: true })
  fs.accessSync(directory, fs.constants.R_OK | fs.constants.W_OK)
  fs.readdirSync(directory)
  temporaryDirectory = fs.mkdtempSync(path.join(directory, '.startup-check-'))
  const file = path.join(temporaryDirectory, 'probe')
  fs.writeFileSync(file, 'ok', { flag: 'wx' })
  if (fs.readFileSync(file, 'utf8') !== 'ok') throw new Error('数据目录读写检查失败')
  fs.unlinkSync(file)
  fs.rmdirSync(temporaryDirectory)
  temporaryDirectory = undefined
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  if (temporaryDirectory) {
    try { fs.unlinkSync(path.join(temporaryDirectory, 'probe')) } catch {}
    try { fs.rmdirSync(temporaryDirectory) } catch {}
  }
}
`

export async function checkDataDirectory(timeoutMs = 5000): Promise<void> {
  const root = path.resolve(process.env.DATA_DIR || (process.platform === 'linux' ? '/' : '.'))
  const directory = path.join(root, 'data')

  await new Promise<void>((resolve, reject) => {
    execFile(
      process.execPath,
      ['--input-type=commonjs', '-e', probe, root],
      { timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 16 * 1024 },
      (error, _stdout, stderr) => {
        if (!error) return resolve()
        const reason = error.killed
          ? `检查超时（${timeoutMs}ms），请检查磁盘或网络盘连接`
          : stderr.trim() || error.message
        reject(new Error(`[startup] 数据目录不可访问: "${directory}"。${reason}`))
      }
    )
  })
}

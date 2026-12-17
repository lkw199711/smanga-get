import Axios from 'axios'
import { execFileSync } from 'node:child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const dataDir = process.env.DATA_DIR
export const dataRoot = dataDir
  ? path.normalize(dataDir) + path.sep
  : (get_os() === 'Linux' ? '/' : '')

/** 替代 os.tmpdir()：返回动态数据根路径（基于 DATA_DIR），测试环境即为隔离的临时目录 */
export function testTmpDir() {
  return dataRoot
}

const configFile = path.join(dataRoot, 'data', `config.${get_os_suffix()}.json`)
const failedChaptersFile = path.join(dataRoot, 'data', 'failed-chapters.json')
function getLogFile(): string {
  const dir = path.join(dataRoot, 'data', 'logs')
  const today = new Date().toISOString().slice(0, 10) // YYYY-MM-DD
  return path.join(dir, `${today}.log`)
}

export class TaskPauseError extends Error {
  pauseTask = true
  /** 暂停后是否把当前任务放回队首，供人工处理完成后继续。 */
  resumeTask: boolean
  /** 调试用：由任务队列读取并在此页面上截图保存错误现场 */
  debugPage?: import('rebrowser-puppeteer').Page

  constructor(message: string, options: { resumeTask?: boolean } = {}) {
    super(message)
    this.name = 'TaskPauseError'
    this.resumeTask = options.resumeTask === true
  }
}

export function isTaskPauseError(error: unknown): error is TaskPauseError {
  return error instanceof TaskPauseError
    || (typeof error === 'object' && error !== null && (error as { pauseTask?: unknown }).pauseTask === true)
}

/**
 * 任务失败错误：检测到不可恢复的异常（如空章节、登录失败、cookie 失效），
 * 抛出此错误将标记当前任务为失败，停止任务循环，但保留队列中剩余任务。
 */
export class TaskAbortError extends Error {
  abortTask = true
  /** 调试用：由任务队列读取并在此页面上截图保存错误现场 */
  debugPage?: import('rebrowser-puppeteer').Page

  constructor(message: string) {
    super(message)
    this.name = 'TaskAbortError'
  }
}

export function isTaskAbortError(error: unknown): error is TaskAbortError {
  return error instanceof TaskAbortError
    || (typeof error === 'object' && error !== null && (error as { abortTask?: unknown }).abortTask === true)
}

/**
 * 任务跳过错误：当前漫画无法处理（如下架），跳过此任务并继续后续队列。
 * 不会触发任务中止或重试。
 */
export class TaskSkipError extends Error {
  skipTask = true

  constructor(message: string) {
    super(message)
    this.name = 'TaskSkipError'
  }
}

export function isTaskSkipError(error: unknown): error is TaskSkipError {
  return error instanceof TaskSkipError
    || (typeof error === 'object' && error !== null && (error as { skipTask?: unknown }).skipTask === true)
}

/**
 * 在错误发生时截取浏览器当前页面状态（截图 + HTML），保存到 data/logs/errors/。
 * 返回保存的目录路径，供日志引用。
 */
export async function captureErrorSnapshot(
  page: import('rebrowser-puppeteer').Page,
  label: string
): Promise<string> {
  const now = new Date()
  const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const safeLabel = label.replace(/[\\/:*?"<>|]/g, '_').substring(0, 30)
  const dir = path.join(dataRoot, 'data', 'logs', 'errors', `${ts}_${safeLabel}`)

  fs.mkdirSync(dir, { recursive: true })

  await page.screenshot({ path: path.join(dir, 'page.png'), fullPage: true }).catch(() => {})
  const html = await page.content().catch(() => '<html><body>failed to get content</body></html>')
  fs.writeFileSync(path.join(dir, 'page.html'), html)

  write_log(`[debug] 错误现场已保存: ${dir}`)
  return dir
}

function pad(n: number) {
  return n.toString().padStart(2, '0')
}

export function get_os() {
  const platform = os.platform()
  if (platform === 'win32') {
    return 'Windows'
  } else if (platform === 'linux') {
    return 'Linux'
  } else if (platform === 'darwin') {
    return 'Darwin'
  } else {
    return 'Other'
  }
}

/**
 * 获取当前操作系统的标识字符串，用于配置文件后缀
 * Windows → 'windows', Linux → 'linux', macOS → 'darwin'
 */
export function get_os_suffix(): string {
  return get_os().toLowerCase()
}

export async function downloadImage(url: string, path: string): Promise<void> {
  const response = await Axios({
    method: 'get',
    url,
    responseType: 'stream',
  })

  const writer = fs.createWriteStream(path)
  response.data.pipe(writer)

  return new Promise((resolve, reject) => {
    writer.on('finish', resolve)
    writer.on('error', reject)
  })
}

export function read_json(file: string) {
  return JSON.parse(fs.readFileSync(file, 'utf-8'))
}

export function write_json(file: string, json: any) {
  fs.writeFileSync(file, JSON.stringify(json, null, 2), 'utf-8')
}

/**
 *
 * @param ms 延迟的时间，单位为毫秒
 * @description: 延迟函数，使用Promise实现
 * @returns
 */
export async function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function saveBase64Image(base64Data: any, filepath: string) {
  const base64Image = base64Data.split(';base64,').pop()
  fs.writeFileSync(filepath, base64Image, { encoding: 'base64' })
}

/**
 *
 * @param logContent 日志内容
 */
export function write_log(logContent: string) {
  console.log(logContent)
  const logPath = getLogFile()
  const logDir = path.dirname(logPath)
  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true })
  }
  fs.appendFileSync(logPath, `${new Date().toLocaleString()} ${logContent} \n`, 'utf-8')
}

export function get_log() {
  const logPath = getLogFile()
  if (!fs.existsSync(logPath)) return ''
  return fs.readFileSync(logPath, 'utf-8')
}

/**
 * 获取指定日期的日志文件内容
 * @param date 日期字符串，格式 YYYY-MM-DD
 */
export function get_log_by_date(date: string): string {
  const logPath = path.join(dataRoot, 'data', 'logs', `${date}.log`)
  if (!fs.existsSync(logPath)) return ''
  return fs.readFileSync(logPath, 'utf-8')
}

/**
 * 列出所有可用的日志日期，降序排列（最新在前）
 */
export function list_log_dates(): string[] {
  const logDir = path.join(dataRoot, 'data', 'logs')
  if (!fs.existsSync(logDir)) return []
  return fs
    .readdirSync(logDir)
    .filter((f) => f.endsWith('.log'))
    .map((f) => f.replace('.log', ''))
    .sort((a, b) => (b > a ? 1 : -1))
}

export function clear_log() {
  fs.writeFileSync(getLogFile(), '', 'utf-8')
}

/**
 * 获取配置文件
 * @description: 获取配置文件
 * @returns
 */
export function get_config(website: string = '') {
  if (!fs.existsSync(configFile)) {
    return null
  }
  const configStr = fs.readFileSync(configFile, 'utf-8')
  const config = JSON.parse(configStr)

  if (website) {
    return config[website]
  }

  return config
}

/**
 * 深合并对象，用于局部更新配置时保持嵌套结构
 */
export function deep_merge(target: any, source: any): any {
  if (source === null || source === undefined) return target
  if (target === null || target === undefined) return source

  if (Array.isArray(source)) {
    return source
  }

  if (typeof source !== 'object' || typeof target !== 'object') {
    return source
  }

  const result = { ...target }
  for (const key of Object.keys(source)) {
    if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
      result[key] = deep_merge(target[key] || {}, source[key])
    } else {
      result[key] = source[key]
    }
  }
  return result
}

/**
 * 获取配置文件路径，用于返回元信息
 */
export function get_config_path(): string {
  return configFile
}

/**
 *
 * @param config 配置文件内容
 */
export function set_config(config: any) {
  ensure_data_dir()
  if (!fs.existsSync(configFile)) {
    fs.writeFileSync(configFile, JSON.stringify(config, null, 2), 'utf-8')
  } else {
    const configStr = fs.readFileSync(configFile, 'utf-8')
    const oldConfig = JSON.parse(configStr)
    const newConfig = { ...oldConfig, ...config }
    fs.writeFileSync(configFile, JSON.stringify(newConfig, null, 2), 'utf-8')
  }
}

/**
 * 深合并更新配置，用于 PATCH 局部保存，不会破坏嵌套结构
 */
export function patch_config(partial: any) {
  ensure_data_dir()
  if (!fs.existsSync(configFile)) {
    fs.writeFileSync(configFile, JSON.stringify(partial, null, 2), 'utf-8')
    return
  }
  const configStr = fs.readFileSync(configFile, 'utf-8')
  const oldConfig = JSON.parse(configStr)
  const newConfig = deep_merge(oldConfig, partial)
  fs.writeFileSync(configFile, JSON.stringify(newConfig, null, 2), 'utf-8')
}

/**
 * 完整替换配置文件
 */
export function replace_config(config: any) {
  ensure_data_dir()
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2), 'utf-8')
}

/**
 * 确保 data 目录存在
 */
function ensure_data_dir() {
  const dir = path.dirname(configFile)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
}

function isOneShotEnabled(value: unknown): boolean {
  return (
    value === true ||
    value === 1 ||
    (typeof value === 'string' && ['true', '1', 'yes', 'on'].includes(value.trim().toLowerCase()))
  )
}

export type TaskCompletionAction = 'exit' | 'shutdown'

export function getTaskCompletionAction(): TaskCompletionAction | null {
  const config = get_config()
  if (isOneShotEnabled(config?.shutdownAfterSetCookie)) return 'shutdown'
  if (isOneShotEnabled(config?.endAfterSetCookie)) return 'exit'
  return null
}

export function executeTaskCompletionAction(action: TaskCompletionAction) {
  if (action === 'shutdown') {
    const os = get_os()
    if (os !== 'Windows' && os !== 'Linux') throw new Error('当前系统不支持自动关机')
    const args = os === 'Windows' ? ['-s', '-t', '0'] : ['-h', 'now']
    const { shutdownAfterSetCookie, endAfterSetCookie } = get_config()
    set_config({ shutdownAfterSetCookie: false, endAfterSetCookie: false })
    try {
      execFileSync('shutdown', args, { timeout: 10000, windowsHide: true })
    } catch (error) {
      set_config({ shutdownAfterSetCookie, endAfterSetCookie })
      throw error
    }
  } else {
    set_config({ endAfterSetCookie: false })
  }
  process.exit(0)
}

export function s_delete(file: string) {
  try {
    fs.rmSync(file, { force: true, recursive: true })
  } catch (err) {
    console.error(err.message)
  }
}

export function copy_folder(source: string, target: string) {
  let files = []

  // 确保目标文件夹存在
  if (!fs.existsSync(target)) {
    fs.mkdirSync(target, { recursive: true })
  }

  // 读取源文件夹中的所有文件和子文件夹
  if (fs.existsSync(source)) {
    files = fs.readdirSync(source)
    files.forEach(function (file) {
      let srcPath = path.join(source, file)
      let destPath = path.join(target, file)
      let stat = fs.statSync(srcPath)

      if (stat.isDirectory()) {
        // 如果是目录，则递归复制
        copy_folder(srcPath, destPath)
      } else {
        // 如果是文件，则直接复制
        fs.copyFileSync(srcPath, destPath)
      }
    })
  }
}

export function make_can_be_floder(name: string): string {
  return name
    .replace(/&lt;/g, '<') // 解码HTML实体
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/<[^>]+>/g, '') // 去除HTML标签
    .replace(/[\/\\:*?"<>|\.]/g, '')
    .replace(/[&<>'"]/g, '')
    .trimStart()
    .trimEnd()
}

export function update_sync_cloud_time(website: string) {
  const config = get_config()
  if (config) {
    config[website].latestSyncCloud = new Date().getTime()
    set_config(config)
  }
}

export const chapterDownloadSuffix = '.downloading'

export function get_failed_chapters() {
  if (!fs.existsSync(failedChaptersFile)) {
    return null
  }
  const configStr = fs.readFileSync(failedChaptersFile, 'utf-8')
  const config = JSON.parse(configStr)

  return config
}

export function set_failed_chapters(chapters: any[]) {
  const failedChapters = get_failed_chapters() || []
  write_json(failedChaptersFile, [...failedChapters, ...chapters])
}

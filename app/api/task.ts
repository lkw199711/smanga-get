import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { runningTaskType, subsribeType, taskProgressType, taskType } from '#type/index.js'
import { normalizeSubscriptionTask, subscriptionKey } from '#utils/source-manga-identity'
import {
  bilibiliBrowser,
  gentlemanBrowser,
  omegascansBrowser,
  toomicsBrowser,
  toomicsBrowserNoUser,
  trackTaskCookieSave,
} from '#api/browser'
import Bilibili from '#services/bilibili'
import OmegaScansUpdate from '#services/omegascans-update'
import Omegascans from '#services/omegascans'
import { PassThroughScheduler, AntiBotScheduler, type TaskScheduler } from '#services/scheduler'
import SyncCloud from '#services/sync-cloud'
import Toomics from '#services/toomics'
import ToomicsAll from '#services/toomics-all'
import { imageAuditTasks, ImageAuditTaskService, isImageAuditTask } from '#services/image-audit'
import {
  chapterRepairDownloadTasks,
  ChapterRepairDownloadTaskService,
  isChapterRepairDownloadTask,
} from '#services/chapter-repair-download'
import ToomicsDayUpdate from '#services/toomics-update'
import ToZip from '#services/tozip'
import { resetGentlemanAccessProbeDecision } from '#services/gentleman-auth'
import { flushLogOperations } from '#utils/log-file'
import {
  captureErrorSnapshot,
  dataRoot,
  get_config,
  getTaskCompletionAction,
  isTaskAbortError,
  isTaskPauseError,
  isTaskSkipError,
  executeTaskCompletionAction,
  write_log,
  type TaskCompletionAction,
} from '#utils/index'

const taskFile = path.join(dataRoot || '', 'data', 'task.json')
const maxRetryCount = 10

// ── 优先级缓存 ────────────────────────────────────────────

type PriorityLevel = 'high' | 'medium' | 'low'

interface PriorityCache {
  highIds: Set<number>
  mediumIds: Set<number>
  threshold: number
}

let priorityCache: PriorityCache = {
  highIds: new Set(),
  mediumIds: new Set(),
  threshold: 3,
}

/** 判断是否为 toomics 相关网站的任务 */
function isToomicsWebsite(website: string): boolean {
  return website === 'toomics' || website.startsWith('toomics-')
}

export const taskSites = ['toomics', 'omegascans', 'gentleman', 'bilibili'] as const
export type TaskQueueKey = 'manga' | (typeof taskSites)[number]
const parallelLimit = 3

export function getTaskQueue(website: string): TaskQueueKey {
  if (typeof website !== 'string') return 'manga'
  return taskSites.find((site) =>
    website === site || website.startsWith(`${site}-`) ||
    website === `sync-${site}` || website.startsWith(`sync-${site}-`)
  ) ?? 'manga'
}

export function isTaskQueueKey(value: unknown): value is TaskQueueKey {
  return value === 'manga' || taskSites.some((site) => site === value)
}

/** 读取 toomics.priority 配置（同步，纯文件读取） */
function readPriorityConfig(): { highPriorityIds: number[]; autoUpgradeThreshold: number } {
  const toomicsConfig = get_config('toomics') || {}
  const priority = toomicsConfig.priority || {}
  return {
    highPriorityIds: (Array.isArray(priority.highPriorityIds) ? priority.highPriorityIds : []) as number[],
    autoUpgradeThreshold: (typeof priority.autoUpgradeThreshold === 'number' ? priority.autoUpgradeThreshold : 3),
  }
}

/** 根据任务 ID 判断优先级（使用缓存） */
function resolveTaskPriority(task: taskType): PriorityLevel {
  const mangaId = typeof task.id === 'number' ? task.id : Number(task.id)
  if (!Number.isFinite(mangaId) || mangaId <= 0) return 'low'

  if (priorityCache.highIds.has(mangaId)) return 'high'
  if (priorityCache.mediumIds.has(mangaId)) return 'medium'
  return 'low'
}

/** 从缓存重新加载 HIGH 优先级配置（同步，无需 DB 查询） */
export function refreshHighPriorityCache(): void {
  const { highPriorityIds, autoUpgradeThreshold } = readPriorityConfig()
  priorityCache = {
    highIds: new Set(highPriorityIds),
    mediumIds: priorityCache.mediumIds,
    threshold: autoUpgradeThreshold,
  }
}

/** 异步刷新 MEDIUM 优先级缓存（查询 manga_results 表） */
export async function refreshMediumPriorityCache(): Promise<void> {
  const { autoUpgradeThreshold } = readPriorityConfig()
  priorityCache.threshold = autoUpgradeThreshold

  try {
    const db = await import('@adonisjs/lucid/services/db')
    const rows = await db.default.rawQuery(
      `SELECT mr.\`id\`, mr.\`chapter_count\`,
        COALESCE((SELECT COUNT(*) FROM manga_chapters mc WHERE mc.manga_result_id = mr.\`id\`), 0) AS indexed_count
       FROM manga_results mr
       WHERE mr.website LIKE 'toomics%'`
    ) as any[]

    const mediumIds = new Set<number>()
    const parsed = Array.isArray(rows) ? rows : (rows[0] || [])
    for (const row of parsed) {
      const mangaId = Number(row.id)
      const chapterCount = Number(row.chapter_count) || 0
      const indexedCount = Number(row.indexed_count) || 0
      if (Number.isFinite(mangaId) && chapterCount - indexedCount >= autoUpgradeThreshold) {
        mediumIds.add(mangaId)
      }
    }

    priorityCache = { ...priorityCache, mediumIds }
    write_log(`[Task] MEDIUM 优先级缓存已刷新，${mediumIds.size} 部漫画自动提级（阈值 >= ${autoUpgradeThreshold} 话）`)
  } catch (error) {
    write_log(`[Task] MEDIUM 优先级缓存刷新失败: ${error instanceof Error ? error.message : error}`)
  }
}

type TaskIdentifier = number | string
type TaskRunResult = 'success' | 'failed' | 'paused' | 'aborted'
type TaskService = {
  start(): Promise<void> | void
}
type TaskServiceFactory = (
  task: taskType,
  reporter: ChapterReporter
) => Promise<TaskService | null> | TaskService | null
type ChapterReporter = {
  setTotal(total: number): void
  report(message: string): void
  message(message: string): void
  subProgress(current: number, total: number): void
}
type TaskAddOptions = {
  tasks?: subsribeType[]
  website?: string
  name?: string
  id?: TaskIdentifier
}
type TaskRemoveOptions = {
  website?: string
  id?: TaskIdentifier
  name?: string
  taskId?: string
  url?: string
}

const noMangaIdWebsites = new Set([
  ...Object.keys(imageAuditTasks),
  ...Object.keys(chapterRepairDownloadTasks),
  'toomics-covers-sc',
  'toomics-covers-tc',
  'omegascans-update',
  'toomics-update-sc',
  'toomics-update-tc',
  'toomics-compress-sc',
  'toomics-compress-tc',
  'omegascans-compress',
  'bilibili-compress',
  'sync-toomics-sc',
  'sync-toomics-tc',
  'sync-omegascans',
])

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function isPresent(value: unknown) {
  return value !== null && value !== undefined && String(value).trim() !== ''
}

function normalizeId(id: unknown) {
  return isPresent(id) ? String(id).trim() : ''
}

function safeLog(message: string) {
  try {
    write_log(message)
  } catch {
    console.warn(message)
  }
}

function taskHasRealMangaId(task: Partial<taskType>) {
  if (noMangaIdWebsites.has(task.website ?? '')) return false
  if (task.id === null || task.id === undefined || task.id === '') return false
  if (typeof task.id === 'number' && (!Number.isFinite(task.id) || task.id <= 0)) return false
  if (typeof task.id === 'string' && !task.id.trim()) return false

  return true
}

// taskId 是队列内部身份，不再覆盖原始 id，避免订阅删除和 service 参数被污染。
function ensureTaskIdentity(task: taskType): taskType {
  return {
    ...task,
    taskId: task.taskId || randomUUID(),
  }
}

function getTaskIdentity(task: Partial<taskType>) {
  if (task.taskId) return `task:${task.taskId}`

  if (taskHasRealMangaId(task)) {
    return [
      'manga',
      task.website ?? '',
      normalizeId(task.id),
      task.name ?? '',
      task.url ?? '',
    ].join('\u0000')
  }

  return ['job', task.website ?? '', task.name ?? '', task.url ?? ''].join('\u0000')
}

function isSameTask(item: taskType, target: TaskRemoveOptions) {
  if (target.taskId) return item.taskId === target.taskId
  if (target.website && item.website !== target.website) return false

  if (isPresent(target.url) && isPresent(item.url)) {
    return item.url === target.url
  }

  if (target.website === 'gentleman' && isPresent(target.name)) {
    return item.name === target.name
  }

  if (isPresent(target.id) && isPresent(item.id)) {
    return normalizeId(item.id) === normalizeId(target.id)
  }

  if (isPresent(target.name)) {
    return item.name === target.name
  }

  return false
}

function reorderTasks(current: taskType[], ordered: taskType[]) {
  const buckets = new Map<string, taskType[]>()

  current.forEach((item) => {
    const key = getTaskIdentity(item)
    buckets.set(key, [...(buckets.get(key) ?? []), item])
  })

  const next: taskType[] = []

  ordered.forEach((item) => {
    const key = getTaskIdentity(item)
    const bucket = buckets.get(key)
    const matched = bucket?.shift()

    if (matched) {
      next.push(matched)
    }
  })

  buckets.forEach((items) => {
    next.push(...items)
  })

  return next
}

function ensureTaskFileDir() {
  fs.mkdirSync(path.dirname(taskFile), { recursive: true })
}

function backupInvalidTaskFile() {
  if (!fs.existsSync(taskFile)) return

  const backupFile = `${taskFile}.invalid-${Date.now()}`
  fs.copyFileSync(taskFile, backupFile)
  safeLog(`[task] 任务文件解析失败，已备份到 ${backupFile}`)
}

function readTaskFile(): taskType[] {
  if (!fs.existsSync(taskFile)) {
    return []
  }

  try {
    const jsonStr = fs.readFileSync(taskFile, 'utf-8').trim()
    if (!jsonStr) return []

    const json = JSON.parse(jsonStr)
    if (!Array.isArray(json)) {
      safeLog('[task] 任务文件不是数组，已按空列表处理')
      return []
    }

    return json.map((task) => ensureTaskIdentity(task))
  } catch (error) {
    backupInvalidTaskFile()
    safeLog(`[task] 读取任务文件失败: ${getErrorMessage(error)}`)

    return []
  }
}

function writeTaskFile(tasks: taskType[]) {
  ensureTaskFileDir()

  const tempFile = `${taskFile}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tempFile, JSON.stringify(tasks, null, 2), 'utf-8')
  fs.renameSync(tempFile, taskFile)
}

/**
 * 读取历史任务文件。
 *
 * 当前实际运行队列由 mangaTask 内存队列负责；这个函数保留给旧调用方。
 */
export function task_read() {
  return readTaskFile()
}

/**
 * 写入完整历史任务文件。
 *
 * 注意：这不是运行队列持久化，只是旧文件 API 的兼容入口。
 */
export function task_write(json: taskType[]) {
  writeTaskFile(json)
}

/**
 * 旧任务文件 API：新增任务到 task.json。
 *
 * 运行中的下载队列请继续使用 mangaTask.add。
 */
export function task_add({ tasks, website, id, name }: TaskAddOptions) {
  const task = task_read()

  if (tasks?.length) {
    task.push(...tasks.map((item) => ensureTaskIdentity(item)))
  } else if (website && isPresent(id) && name !== undefined) {
    task.push(ensureTaskIdentity({ website, id: id as TaskIdentifier, name }))
  }

  task_write(task)
}

/**
 * 旧任务文件 API：从 task.json 移除一条任务。
 */
export function task_remove({ website, id, name, taskId, url }: TaskRemoveOptions) {
  const task = task_read()
  const index = task.findIndex((item) => isSameTask(item, { website, id, name, taskId, url }))

  if (index !== -1) {
    task.splice(index, 1)
    task_write(task)
  }
}

async function closeBrowser(name: string, browserManager: { close(): Promise<void> }) {
  await browserManager.close().catch((error) => {
    safeLog(`[browser] 关闭 ${name} 浏览器失败: ${getErrorMessage(error)}`)
  })
}

export async function close_all_browsers() {
  await Promise.all(taskSites.map(closeSiteBrowsers))
}

async function closeSiteBrowsers(site: TaskQueueKey) {
  switch (site) {
    case 'toomics':
      await Promise.all([
        closeBrowser('toomics', toomicsBrowser),
        closeBrowser('toomics-no-user', toomicsBrowserNoUser),
      ])
      break
    case 'bilibili':
      await closeBrowser(site, bilibiliBrowser)
      break
    case 'omegascans':
      await closeBrowser(site, omegascansBrowser)
      break
    case 'gentleman':
      resetGentlemanAccessProbeDecision()
      await closeBrowser(site, gentlemanBrowser)
      break
  }
}

class TaskProgress {
  private runningTask: runningTaskType

  getRunning() {
    return this.runningTask
  }

  constructor(task: taskType, stage = '准备执行') {
    const now = new Date().toISOString()
    this.runningTask = {
      status: 'running',
      task,
      progress: {
        percent: 0,
        stage,
        message: `${task.website} ${task.name || task.id} 任务开始执行`,
        updatedAt: now,
      },
      startedAt: now,
      updatedAt: now,
    }
  }

  setProgress(progress: Partial<Omit<taskProgressType, 'updatedAt'>>) {
    if (this.runningTask.status !== 'running') return
    const now = new Date().toISOString()
    this.runningTask = {
      ...this.runningTask,
      progress: {
        ...this.runningTask.progress,
        ...progress,
        percent: Math.max(0, Math.min(progress.percent ?? this.runningTask.progress.percent, 100)),
        updatedAt: now,
      },
      updatedAt: now,
    }
  }

  /**
   * 创建可动态设置章节总数的进度报告器。
   *
   * service 可先调用 setTotal 设置总章节数，再通过 report/subProgress 推进进度。
   */
  createChapterReporter(stage = '下载中'): ChapterReporter {
    let completedCount = 0
    let totalChapters = 0
    const startPercent = 5
    const endPercent = 95

    const update = () => {
      const percent =
        totalChapters > 0
          ? startPercent + ((endPercent - startPercent) * completedCount) / totalChapters
          : startPercent
      this.setProgress({
        percent: Math.round(percent),
        stage,
        current: completedCount,
        total: totalChapters,
      })
    }

    return {
      setTotal: (total: number) => {
        totalChapters = total
        update()
      },
      report: (message: string) => {
        completedCount++
        this.setProgress({
          stage,
          message,
          subCurrent: undefined,
          subTotal: undefined,
        })
        update()
      },
      message: (message: string) => {
        this.setProgress({ message })
      },
      subProgress: (current: number, total: number) => {
        this.setProgress({ subCurrent: current, subTotal: total })
      },
    }
  }

  finishCurrentTask(message = '任务执行完成') {
    const now = new Date().toISOString()
    this.runningTask = {
      ...this.runningTask,
      status: 'success',
      progress: {
        ...this.runningTask.progress,
        percent: 100,
        stage: '执行完成',
        message,
        updatedAt: now,
      },
      updatedAt: now,
    }
  }

  failCurrentTask(error: unknown) {
    const message = getErrorMessage(error)
    const now = new Date().toISOString()
    this.runningTask = {
      ...this.runningTask,
      status: 'failed',
      error: message,
      progress: {
        ...this.runningTask.progress,
        stage: '执行失败',
        message,
        updatedAt: now,
      },
      updatedAt: now,
    }
  }

  pauseCurrentTask(error: unknown) {
    const message = getErrorMessage(error)
    const now = new Date().toISOString()
    this.runningTask = {
      ...this.runningTask,
      status: 'paused',
      error: message,
      progress: {
        ...this.runningTask.progress,
        stage: '任务已暂停',
        message,
        updatedAt: now,
      },
      updatedAt: now,
    }
  }

}

export class MangaTask {
  // 保留全局顺序供串行模式使用，各站点从这份列表读取各自的待办任务。
  private tasks: taskType[]
  private workers = new Map<TaskQueueKey, Promise<void>>()
  private progress = new Map<TaskQueueKey, TaskProgress>()
  private lastSite: TaskQueueKey | null = null
  private stopped = new Set<TaskQueueKey>()
  private paused = new Set<TaskQueueKey>()
  private manualAuth = new Set<TaskQueueKey>()
  private parallel = false
  private draining = false
  private finalizing = false
  private loop: Promise<void> | null = null
  private savedCookie = false
  private retryCounts = new Map<string, number>()
  private serviceFactory: TaskServiceFactory
  private passThrough = new PassThroughScheduler()
  scheduler: TaskScheduler

  constructor(
    tasks: taskType[],
    serviceFactory?: TaskServiceFactory,
    private complete: (action: TaskCompletionAction, canComplete: () => boolean) => void | Promise<void>
      = executeTaskCompletionAction
  ) {
    this.tasks = tasks.map(ensureTaskIdentity)
    this.serviceFactory = serviceFactory ?? ((task, reporter) =>
      createTaskService(task, reporter, (candidate) => this.enqueueChapterRepair(candidate)))
    this.scheduler = new AntiBotScheduler()
  }

  get running() {
    return this.loop !== null
  }

  get() {
    return this.tasks
  }

  getRunning(site?: TaskQueueKey) {
    const key = site ?? this.paused.values().next().value ?? this.lastSite
    return key ? this.progress.get(key)?.getRunning() ?? null : null
  }

  hasActiveTask(matches: (task: taskType) => boolean) {
    return [...this.progress.values()].some((item) => {
      const active = item.getRunning()
      return (active.status === 'running' || active.status === 'paused') && matches(active.task)
    })
  }

  setParallel(enabled: boolean) {
    if (enabled === this.parallel) return
    this.parallel = enabled
    this.draining = !enabled && (this.workers.size > 0 || this.occupied > 1)
    void this.run()
  }

  get mode() {
    if (this.draining) return 'draining'
    return this.parallel ? 'parallel' : 'serial'
  }

  private get occupied() {
    return this.workers.size + this.manualAuth.size
  }

  private get completionAction() {
    return this.savedCookie ? getTaskCompletionAction() : null
  }

  snapshot() {
    const serial = this.mode === 'serial'
    const waiting = this.tasks.filter((task) => !this.isPausedTask(task))
    const queues = (['manga', ...taskSites] as const).map((key) => {
      const global = key === 'manga' && serial
      return {
        key,
        waiting: global ? waiting : serial ? [] : waiting.filter((task) => getTaskQueue(task.website) === key),
        current: global ? this.getRunning() : serial ? null : this.getRunning(key),
        stopped: global ? this.stopped.size > 0 : this.stopped.has(key),
        authenticating: global ? this.manualAuth.size > 0 : this.manualAuth.has(key),
      }
    })
    return {
      mode: this.mode,
      queues,
      occupied: this.occupied,
      limit: serial ? 1 : parallelLimit,
      waiting: waiting.length,
      paused: this.paused.size,
      completionAction: this.completionAction,
    }
  }

  private isPausedTask(task: taskType) {
    const site = getTaskQueue(task.website)
    return this.paused.has(site) && this.getRunning(site)?.task.taskId === task.taskId
  }

  add(task: taskType) {
    const identityTask = ensureTaskIdentity(task)

    // 仅对 toomics 相关且带真实漫画 ID 的任务按优先级插入
    if (isToomicsWebsite(task.website ?? '') && taskHasRealMangaId(task)) {
      this.insertByPriority(identityTask)
    } else {
      this.tasks.push(identityTask)
    }

    const site = getTaskQueue(task.website)
    if (this.parallel) {
      if (!this.workers.has(site)) this.stopped.delete(site)
    } else if (this.workers.size === 0) {
      this.stopped.clear()
    }
    void this.run()
  }

  /** 按优先级插入任务：HIGH → 头部，MEDIUM → HIGH 之后，LOW → 尾部 */
  protected insertByPriority(task: taskType): void {
    const priority = resolveTaskPriority(task)

    if (priority === 'high') {
      this.tasks.unshift(task)
      return
    }

    if (priority === 'medium') {
      // 插入到最后一个 HIGH 任务之后
      let insertIdx = 0
      for (let i = this.tasks.length - 1; i >= 0; i--) {
        if (resolveTaskPriority(this.tasks[i]) === 'high') {
          insertIdx = i + 1
          break
        }
      }
      this.tasks.splice(insertIdx, 0, task)
      return
    }

    // LOW：直接 push 到尾部
    this.tasks.push(task)
  }

  remove(target: Partial<taskType> | TaskIdentifier) {
    const removeTarget: TaskRemoveOptions =
      typeof target === 'object'
        ? {
            taskId: target.taskId,
            id: target.id,
            website: target.website,
            name: target.name,
            url: target.url,
          }
        : { id: target }

    const index = this.tasks.findIndex((item) => isSameTask(item, removeTarget))

    if (index !== -1) {
      this.tasks.splice(index, 1)
      if (this.completionAction) void this.run()
    }
  }

  reorder(tasks: taskType[], queue?: TaskQueueKey) {
    const matches = (task: taskType) => !this.isPausedTask(task) &&
      (queue === undefined || getTaskQueue(task.website) === queue)
    const reordered = reorderTasks(this.tasks.filter(matches), tasks)
    let index = 0
    this.tasks = this.tasks.map((task) => matches(task) ? reordered[index++] : task)
    return reordered
  }

  clear(queue?: TaskQueueKey) {
    this.tasks = this.tasks.filter((task) =>
      this.isPausedTask(task) || (queue !== undefined && getTaskQueue(task.website) !== queue)
    )
    void this.run()
  }

  enqueueSubscriptionDownload(candidate: taskType): boolean {
    const key = subscriptionKey(candidate)
    const matches = (task: taskType) => !task.repairOnly && subscriptionKey(task) === key
    const queued = this.tasks.find(matches)
    if (queued) {
      if (candidate.fromCatalogScan) queued.fromCatalogScan = true
      return false
    }
    if (this.hasActiveTask(matches)) return false
    this.add(normalizeSubscriptionTask(candidate))
    return true
  }

  removeSubscriptionDownload(subscription: subsribeType) {
    const key = subscriptionKey(subscription)
    const task = this.tasks.find((item) => !item.repairOnly && !item.fromCatalogScan && subscriptionKey(item) === key)
    if (task) this.remove({ taskId: task.taskId })
  }

  private enqueueChapterRepair(candidate: taskType): boolean {
    if (this.findChapterRepair(candidate)) return false
    this.add(candidate)
    return true
  }

  private findChapterRepair(candidate: Pick<taskType, 'website' | 'name' | 'langTag'>) {
    const matches = (task: taskType) => task.repairOnly &&
      task.website === candidate.website && task.name === candidate.name &&
      task.langTag === candidate.langTag
    const active = this.getRunning(getTaskQueue(candidate.website))
    return this.tasks.find(matches) ??
      (active && (active.status === 'running' || active.status === 'paused') && matches(active.task)
        ? active.task
        : undefined)
  }

  hasQueuedChapterRepair(candidate: Pick<taskType, 'website' | 'name' | 'langTag'>, chapters: ReadonlySet<string>) {
    const task = this.findChapterRepair(candidate)
    return Boolean(task && (!task.repairSelection || task.repairSelection.some(({ name }) => chapters.has(name))))
  }

  enqueueSelectedChapterRepair(candidate: taskType) {
    const existing = this.findChapterRepair(candidate)
    if (existing) {
      const sameSelection = candidate.repairSelection?.every((chapter) =>
        existing.repairSelection?.some((other) => other.name === chapter.name && other.backupId === chapter.backupId)
      )
      return { taskId: existing.taskId, conflict: !sameSelection, queued: false }
    }
    const task = ensureTaskIdentity(candidate)
    this.add(task)
    return { taskId: task.taskId, conflict: false, queued: true }
  }

  run(): Promise<void> {
    this.loop ??= Promise.resolve()
      .then(() => this.drain())
      .catch((error) => safeLog(`[MangaTask] 调度失败: ${getErrorMessage(error)}`))
      .finally(() => {
        this.loop = null
        if (this.workers.size) void this.run()
      })
    this.dispatch()
    return this.loop
  }

  beginManualAuth(site: TaskQueueKey) {
    if (
      this.finalizing || this.draining || this.occupied >= (this.parallel ? parallelLimit : 1) ||
      this.workers.has(site) || this.manualAuth.has(site)
    ) return false

    this.manualAuth.add(site)
    return true
  }

  endManualAuth(site: TaskQueueKey, authenticated = false) {
    this.manualAuth.delete(site)
    const resumed = authenticated && this.resume(site)
    void this.run()
    return resumed
  }

  resume(site = this.paused.values().next().value): boolean {
    if (!site || this.workers.has(site) || !this.paused.has(site)) return false
    const taskId = this.getRunning(site)?.task.taskId
    const index = this.tasks.findIndex((task) => task.taskId === taskId)
    if (index >= 0) this.tasks.unshift(...this.tasks.splice(index, 1))
    this.paused.delete(site)
    this.progress.delete(site)
    void this.run()
    return true
  }

  private canRun(site: TaskQueueKey) {
    return !this.paused.has(site) && !this.stopped.has(site) && !this.manualAuth.has(site)
  }

  private dispatch() {
    if (this.finalizing) return
    if (this.draining && this.workers.size === 0 && this.occupied <= 1) this.draining = false
    if (this.draining || (!this.parallel && (this.paused.size || this.stopped.size))) return

    const limit = this.parallel ? parallelLimit : 1
    while (this.occupied < limit) {
      const index = this.tasks.findIndex((task) => {
        const site = getTaskQueue(task.website)
        return this.canRun(site) && !this.workers.has(site)
      })
      if (index === -1) break

      const [task] = this.tasks.splice(index, 1)
      const site = getTaskQueue(task.website)
      this.workers.set(site, Promise.resolve()
        .then(() => this.runSite(site, task))
        .catch((error) => safeLog(`[MangaTask] ${site} 队列失败: ${getErrorMessage(error)}`))
        .finally(() => this.workers.delete(site))
        .then(() => undefined))
    }
  }

  private async drain() {
    while (true) {
      this.dispatch()
      if (this.workers.size) {
        await Promise.race(this.workers.values())
        continue
      }

      if (this.tasks.length || this.paused.size || this.manualAuth.size) return
      this.finalizing = true
      try {
        await close_all_browsers()
        if (this.tasks.length) continue
        if (this.completionAction) {
          await flushLogOperations()
          if (this.tasks.length) continue
        }
        const action = this.completionAction
        if (action) {
          await this.complete(action, () => this.tasks.length === 0)
          if (this.tasks.length) continue
        }
        this.savedCookie = false
        if (!this.stopped.size) {
          this.progress.clear()
          this.lastSite = null
        }
        return
      } finally {
        this.finalizing = false
      }
    }
  }

  private async runSite(site: TaskQueueKey, firstTask: taskType) {
    const scheduler: TaskScheduler = site === 'toomics' || !(this.scheduler instanceof AntiBotScheduler)
      ? this.scheduler
      : this.passThrough
    let task: taskType | undefined = firstTask

    try {
      while (task) {
        const progress = new TaskProgress(task, '等待调度')
        this.progress.set(site, progress)
        this.lastSite = site
        const result = await this.runTask(task, progress, scheduler)
        if (result === 'paused') {
          this.paused.add(site)
          break
        }
        if (result === 'aborted' || !scheduler.shouldContinue()) {
          this.stopped.add(site)
          break
        }
        task = this.takeNextForSite(site)
      }
    } finally {
      await closeSiteBrowsers(site)
      await scheduler.flush?.()
    }
  }

  private takeNextForSite(site: TaskQueueKey) {
    if (this.draining || (!this.parallel && (this.paused.size || this.stopped.size))) return
    const index = this.parallel
      ? this.tasks.findIndex((task) => {
        const key = getTaskQueue(task.website)
        return this.canRun(key) && (key === site || !this.workers.has(key))
      })
      : 0
    const next = this.tasks[index]
    if (next && getTaskQueue(next.website) === site) return this.tasks.splice(index, 1)[0]
  }

  private async runTask(task: taskType, progress: TaskProgress, scheduler: TaskScheduler): Promise<TaskRunResult> {
    let result: TaskRunResult = 'failed'
    let shouldRunCleanup = true

    try {
      await scheduler.beforeTask(task)
      progress.setProgress({
        stage: '准备任务服务',
        message: `${task.website} ${task.name || task.id} 正在准备`,
      })

      const stage = isImageAuditTask(task.website) ? '检测中'
        : isChapterRepairDownloadTask(task.website) ? '扫描修复标记' : undefined
      const reporter = progress.createChapterReporter(stage)
      const taskService = await this.serviceFactory(task, reporter)

      if (!taskService) {
        const error = new Error(`未知网站: ${task.website}`)
        write_log(`[MangaTask] ${error.message}`)
        progress.failCurrentTask(error)
        return result
      }

      reporter.message(`${task.website} ${task.name || task.id} 正在执行`)
      await trackTaskCookieSave(() => { this.savedCookie = true }, () => taskService.start())

      result = 'success'
      this.clearRetryCount(task)
      progress.finishCurrentTask()

      return result
    } catch (error) {
      // ── 错误现场截图（由队列层统一管理）──
      const debugPage = (error as any)?.debugPage
      if (debugPage) {
        const label = (error as any).name === 'TaskPauseError' ? 'mobile-verify' : 'abort'
        await captureErrorSnapshot(debugPage, label).catch(() => {})
        await debugPage.close().catch(() => {})
      }

      if (isTaskPauseError(error)) {
        result = 'paused'
        shouldRunCleanup = false
        if (error.resumeTask === true) {
          this.tasks.unshift(task)
        }
        progress.pauseCurrentTask(error)
        write_log(`[Task] ${task.id} ${task.name} 任务已暂停: ${getErrorMessage(error)}`)
        return result
      }

      if (isTaskSkipError(error)) {
        result = 'failed'
        this.clearRetryCount(task)
        progress.failCurrentTask(error)
        write_log(`[Task] 跳过任务: ${getErrorMessage(error)}`)
        return result
      }

      if (isTaskAbortError(error)) {
        result = 'aborted'
        progress.failCurrentTask(error)
        write_log(`[Task] 检测到异常状态，停止当前任务: ${getErrorMessage(error)}`)
        return result
      }

      progress.failCurrentTask(error)
      write_log(`[Task] ${task.id} ${task.name} 任务执行失败: ${getErrorMessage(error)}`)
      this.requeueFailedTask(task)

      return result
    } finally {
      if (shouldRunCleanup) {
        await scheduler.afterTask(task, result === 'success').catch((error) => {
          safeLog(`[MangaTask] 调度器 afterTask 执行失败: ${getErrorMessage(error)}`)
        })
      }
    }
  }

  private requeueFailedTask(task: taskType) {
    const retryKey = getTaskIdentity(task)
    const retryCount = (this.retryCounts.get(retryKey) ?? 0) + 1

    if (retryCount > maxRetryCount) {
      write_log(`[Task] ${task.id} ${task.name} 任务重试超过${maxRetryCount}次，跳过`)
      this.retryCounts.delete(retryKey)
      return
    }

    this.retryCounts.set(retryKey, retryCount)
    // 重试任务也按优先级插入
    if (isToomicsWebsite(task.website ?? '') && taskHasRealMangaId(task)) {
      this.insertByPriority(task)
    } else {
      this.tasks.push(task)
    }
  }

  private clearRetryCount(task: taskType) {
    this.retryCounts.delete(getTaskIdentity(task))
  }

}

async function createTaskService(
  task: taskType,
  reporter: ChapterReporter,
  enqueueRepair: (candidate: taskType) => boolean
): Promise<TaskService | null> {
  if (isImageAuditTask(task.website)) {
    return new ImageAuditTaskService(imageAuditTasks[task.website].site, reporter)
  }
  if (isChapterRepairDownloadTask(task.website)) {
    return new ChapterRepairDownloadTaskService(chapterRepairDownloadTasks[task.website].site, reporter, enqueueRepair)
  }
  switch (task.website) {
    case 'toomics':
      return new Toomics(task, reporter)
    case 'bilibili':
      return new Bilibili(task, reporter)
    case 'omegascans':
      return new Omegascans(task, reporter)
    case 'gentleman': {
      const { default: Gentleman } = await import('#services/gentleman')
      return new Gentleman(task, reporter)
    }
    case 'omegascans-update':
      return new OmegaScansUpdate({}, reporter)
    case 'toomics-update-sc':
      return new ToomicsDayUpdate('sc', reporter)
    case 'toomics-update-tc':
      return new ToomicsDayUpdate('tc', reporter)
    case 'toomics-covers-sc':
      return new ToomicsAll('sc', false, reporter)
    case 'toomics-covers-tc':
      return new ToomicsAll('tc', false, reporter)
    case 'toomics-compress-sc':
      return new ToZip('toomics-sc', false, reporter)
    case 'toomics-compress-tc':
      return new ToZip('toomics-tc', false, reporter)
    case 'omegascans-compress':
      return new ToZip('omegascans', true, reporter)
    case 'bilibili-compress':
      return new ToZip('bilibili', true, reporter)
    case 'sync-toomics-sc':
      return new SyncCloud('toomics-sc', '.', false, reporter)
    case 'sync-toomics-tc':
      return new SyncCloud('toomics-tc', '.', false, reporter)
    case 'sync-omegascans':
      return new SyncCloud('omegascans', '.', false, reporter)
    default:
      return null
  }
}

const mangaTask = new MangaTask([])
mangaTask.setParallel(get_config()?.parallelTasks === true)

export { mangaTask }

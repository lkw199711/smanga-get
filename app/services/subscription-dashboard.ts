import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { subscribe_read } from '#api/subsribe'
import { mangaTask } from '#api/task'
import { chapterRepairStore, repairPathKey, type RepairMark } from '#services/chapter-repair-store'
import { resolveChapterRepairTask, type RepairSiteKey } from '#services/chapter-repair-download'
import { encodeMangaFileToken, ensureMangaIndexSchema } from '#services/manga_index'
import { listSourceCatalog, type CatalogManga } from '#services/source-manga-catalog'
import { subscriptionDatabase } from '#services/subscription-schema'
import type { ChapterRepairSelection, subsribeType } from '#type/index.js'
import { clearChapterRepairMarks, pendingChapterRepairs, resolveChapterRepairDirectory } from '#utils/chapter-repair'
import { get_config, make_can_be_floder } from '#utils/index'
import { isToomicsManga, sourceMangaKey, subscriptionKey, toomicsLanguage } from '#utils/source-manga-identity'

export type DashboardSite = 'toomics' | 'omegascans' | 'gentleman'
export type DashboardMode = 'all' | 'subscribed' | 'issues'
type Book = {
  key: string
  name: string
  scope: RepairSiteKey
  language?: string
  source?: CatalogManga
  subscription?: subsribeType
  task?: subsribeType
  manga?: string
  marks: RepairMark[]
  coverPath?: string
  remoteCover?: string
}
type LocalBook = {
  website: string
  manga_id: string | null
  source_path: string | null
  cover_path: string | null
  remote_cover: string | null
}

export function isDashboardSite(site: unknown): site is DashboardSite {
  return site === 'toomics' || site === 'omegascans' || site === 'gentleman'
}

function subscriptionSite(item: subsribeType) {
  return isToomicsManga(item.website) ? 'toomics' : item.website
}

function languageOf(item: subsribeType) {
  return toomicsLanguage(item.url, item.langTag, item.website) ?? 'tc'
}

function toomicsScope(language: string): RepairSiteKey {
  return language === 'sc' ? 'toomics-sc' : language === 'en' ? 'toomics-en' : 'toomics-tc'
}

function folderKey(name: string) {
  return repairPathKey(make_can_be_floder(name))
}

function catalogTask(source: CatalogManga): subsribeType {
  return {
    website: source.website, id: source.id, name: source.name, url: source.url,
    langTag: source.language || undefined, series_slug: source.slug, status: source.status,
    chapterCount: source.downloadableChapters ?? source.totalChapters,
    adult: source.payload.audlt === true,
  }
}

function bookScope(config: Record<string, { downloadPath?: string }>, site: DashboardSite, library: string, marks: RepairMark[]) {
  const scopes: RepairSiteKey[] = site === 'toomics' ? ['toomics-tc', 'toomics-sc', 'toomics-en'] : [site]
  const matches = scopes.filter((scope) => {
    const downloadPath = config[scope]?.downloadPath
    return downloadPath && repairPathKey(path.resolve(downloadPath)) === repairPathKey(library)
  })
  const known = scopes.filter((scope) => marks.some((mark) => mark.website === scope))
  if (known.length === 1 && (matches.length === 0 || matches.includes(known[0]))) return known[0]
  if (matches.length === 1 && marks.every((mark) => !mark.website || mark.website === site || mark.website === matches[0])) {
    return matches[0]
  }
}

async function dashboardBooks(site: DashboardSite) {
  await ensureMangaIndexSchema()
  const config = get_config() ?? {}
  const books = new Map<string, Book>()
  for (const item of subscribe_read()) {
    if (subscriptionSite(item) !== site) continue
    const key = subscriptionKey(item)
    const language = site === 'toomics' ? languageOf(item) : undefined
    books.set(key, { key, name: item.name, scope: language ? toomicsScope(language) : site as RepairSiteKey,
      language, subscription: item, task: item, marks: [], remoteCover: item.cover })
  }
  if (site !== 'gentleman') {
    for (const source of listSourceCatalog(site)) {
      const key = sourceMangaKey(site, source.id, source.language)
      const existing = books.get(key)
      const task = catalogTask(source)
      const scope = site === 'toomics' ? toomicsScope(source.language) : site
      const book = existing ?? { key, name: source.name, scope, marks: [] }
      book.source = source
      book.language = source.language || undefined
      book.task = existing?.subscription ? { ...task, ...existing.subscription, langTag: task.langTag } : task
      book.coverPath = source.coverPath
      book.remoteCover = source.cover ?? book.remoteCover
      books.set(key, book)
    }
  }

  const byName = new Map<string, Book[]>()
  for (const book of books.values()) {
    for (const name of new Set([folderKey(book.name), folderKey(book.source?.name ?? book.name)])) {
      const key = `${book.scope}\0${name}`
      const matches = byName.get(key) ?? []
      matches.push(book)
      byName.set(key, matches)
    }
  }
  const localRows = subscriptionDatabase().prepare(`SELECT website, manga_id, source_path, cover_path, remote_cover
    FROM manga_results WHERE website = ? OR website LIKE ? ORDER BY crawled_at DESC`)
    .all(site, site === 'toomics' ? 'toomics-%' : site) as LocalBook[]
  const localPathMatches = new Map<string, Book | null>()
  const indexed = new Set<Book>()
  for (const row of localRows) {
    const scope = site === 'toomics' ? toomicsScope(toomicsLanguage(undefined, undefined, row.website) ?? 'tc') : site
    const identity = Number(row.manga_id)
    let matches: Book[] = []
    if (site !== 'gentleman' && Number.isSafeInteger(identity) && identity > 0) {
      const book = books.get(sourceMangaKey(site, identity, site === 'toomics' ? scope.slice(8) : ''))
      if (book) matches = [book]
    } else if (row.source_path) {
      matches = byName.get(`${scope}\0${folderKey(path.basename(row.source_path))}`) ?? []
    }
    if (matches.length !== 1) continue
    const [book] = matches
    if (row.source_path) {
      const key = repairPathKey(path.resolve(row.source_path))
      localPathMatches.set(key, localPathMatches.has(key) && localPathMatches.get(key) !== book ? null : book)
    }
    if (indexed.has(book)) continue
    indexed.add(book)
    book.coverPath = row.cover_path ?? book.coverPath
    book.remoteCover = row.remote_cover ?? book.remoteCover
  }

  const issueBooks = new Map<string, RepairMark[]>()
  for (const { manga, mark } of chapterRepairStore().listIndexed()) {
    const marks = issueBooks.get(manga) ?? []
    marks.push(mark)
    issueBooks.set(manga, marks)
  }
  for (const [manga, marks] of issueBooks) {
    const scope = bookScope(config, site, path.dirname(manga), marks)
    if (!scope) continue
    const matches = byName.get(`${scope}\0${folderKey(path.basename(manga))}`) ?? []
    const localMatch = localPathMatches.get(repairPathKey(manga))
    const book = localMatch?.scope === scope ? localMatch : localMatch === undefined && matches.length === 1 ? matches[0] : undefined
    if (book && (!book.manga || book.manga === manga)) {
      book.manga = manga
      book.marks = marks
    } else {
      const key = `repair:${createHash('sha256').update(repairPathKey(manga)).digest('hex')}`
      books.set(key, { key, scope, manga, name: path.basename(manga), marks,
        language: site === 'toomics' ? scope.slice(8) : undefined })
    }
  }
  return books
}

function summarize(book: Book) {
  return {
    key: book.key, name: book.name, language: book.language, subscription: book.subscription,
    task: book.task, coverToken: book.coverPath ? encodeMangaFileToken(book.coverPath) : undefined,
    remoteCover: book.remoteCover, status: book.source?.status ?? book.task?.status,
    chapterCount: book.source?.downloadableChapters ?? book.source?.totalChapters ?? book.task?.chapterCount,
    issueCount: book.marks.length,
  }
}

export async function listSubscriptionDashboard(site: DashboardSite, mode: DashboardMode, page: number, keyword = '') {
  const books = [...(await dashboardBooks(site)).values()]
  const needle = keyword.trim().toLocaleLowerCase()
  const filtered = books.filter((book) =>
    (mode !== 'subscribed' || book.subscription) &&
    (mode !== 'issues' || book.marks.length > 0) &&
    (!needle || book.name.toLocaleLowerCase().includes(needle) || book.source?.name.toLocaleLowerCase().includes(needle))
  )
  if (mode !== 'subscribed') filtered.sort((a, b) =>
    Number(b.marks.length > 0) - Number(a.marks.length > 0) ||
    Number(Boolean(b.subscription)) - Number(Boolean(a.subscription)) || a.name.localeCompare(b.name, 'zh-CN'))
  const pageSize = 12
  const currentPage = Math.min(page, Math.max(1, Math.ceil(filtered.length / pageSize)))
  return {
    books: filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize).map(summarize),
    page: currentPage, pageSize, total: filtered.length,
    issueBooks: books.filter((book) => book.marks.length > 0).length,
    subscriptions: books.filter((book) => book.subscription).length,
  }
}

function relatedChapters(mark: RepairMark, marks: RepairMark[]) {
  const related = new Set([mark.name])
  for (const entry of marks) {
    for (const archive of entry.archives ?? []) {
      if (!archive.projection) continue
      const sourceNames = archive.projection.sources?.map(({ chapter }) => chapter) ?? []
      const group = marks.filter(({ name, audit }) =>
        name === entry.name || sourceNames.includes(name) || audit?.archive === archive.name
      ).map(({ name }) => name)
      if (group.includes(mark.name)) for (const name of group) related.add(name)
    }
  }
  return [...related]
}

export async function getSubscriptionIssues(site: DashboardSite, key: string) {
  const book = (await dashboardBooks(site)).get(key)
  if (!book) return
  return book.marks.map((mark) => ({
    name: mark.name,
    backupId: mark.backupId,
    blocked: Boolean(mark.blocked || mark.retryAfter),
    reason: mark.blocked?.reason ?? (mark.retryAfter ? '旧版延期记录' : undefined),
    expectedPages: mark.audit?.expectedPages ?? mark.minimumPages,
    missingPages: mark.audit?.missingPages,
    details: mark.audit?.details ?? [],
    archive: mark.audit?.archive ?? mark.archives?.[0]?.name,
    related: relatedChapters(mark, book.marks),
  }))
}

export async function clearSubscriptionIssues(site: DashboardSite, key: string, selection: ChapterRepairSelection[]) {
  const book = (await dashboardBooks(site)).get(key)
  if (!book?.manga) throw new Error('没有找到相应的异常记录，请刷新列表')
  const chapters = new Set(selection.map(({ name }) => name))
  if (mangaTask.hasQueuedChapterRepair({ website: site, name: path.basename(book.manga), langTag: book.language }, chapters)) {
    throw new Error('所选章节已有排队、执行中或等待验证的补缺任务，请稍后再清除')
  }
  return clearChapterRepairMarks(book.manga, selection)
}

export async function createSubscriptionRepairTask(site: DashboardSite, key: string, selected: string[]) {
  const book = (await dashboardBooks(site)).get(key)
  if (!book?.manga) throw new Error('没有找到待补缺的章节，请刷新后重试')
  const configuredRoot = get_config(book.scope)?.downloadPath
  if (!configuredRoot) throw new Error('请先配置该站点的下载目录')
  const root = resolveChapterRepairDirectory(configuredRoot)
  if (!(await fs.stat(root).catch(() => undefined))?.isDirectory() ||
    repairPathKey(path.dirname(book.manga)) !== repairPathKey(root) ||
    repairPathKey(resolveChapterRepairDirectory(book.manga)) !== repairPathKey(book.manga)) {
    throw new Error('漫画下载目录当前不可用，请检查配置后重试')
  }
  const pending = pendingChapterRepairs(book.manga)
  const marks = chapterRepairStore().list(book.manga).filter(({ name }) => pending.has(name))
  const names = new Set(selected)
  const targets = marks.filter(({ name }) => names.has(name))
  if (targets.length !== names.size) throw new Error('部分章节已更新，请刷新后重新选择')
  if (targets.some((mark) => relatedChapters(mark, marks).some((name) => !names.has(name)))) {
    throw new Error('合并 ZIP 涉及其他异常章节，请一起选择后再补缺')
  }
  const task = await resolveChapterRepairTask(book.scope, book.manga, names, book.task)
  if (!task) throw new Error('无法确认原站漫画或章节链接，异常记录已保留')
  if (site === 'gentleman' && !task.url && task.repairChapters?.length !== targets.length) {
    throw new Error('部分章节缺少原站链接，请检查后重新选择')
  }
  const current = chapterRepairStore()
  if (targets.some(({ name, backupId }) => current.get(book.manga!, name)?.backupId !== backupId)) {
    throw new Error('部分章节已更新，请刷新后重新选择')
  }
  return { ...task, repairSelection: targets.map(({ name, backupId }) => ({ name, backupId })) }
}

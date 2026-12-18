import fs from 'node:fs/promises'
import path from 'node:path'
import axios from 'axios'
import sharp from 'sharp'
import type { Page } from 'rebrowser-puppeteer'
import type { UseBrowser } from '#api/browser'
import { writeFileAtomically } from '#utils/async-file'
import { write_log } from '#utils/index'
import { minimumPageSize } from '../chapter-page-audit.js'
import { createToomicsMetadataAgent } from './metadata-image-http.js'

const acceptImage = 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'

export type ToomicsMetadataImage = {
  file: string
  url: string
  current: boolean
  cachedFiles?: string[]
}

export function toomicsImageUrl(source: string | undefined, base: string): string {
  if (!source?.trim()) return ''
  try {
    const url = new URL(source.trim().replace(/&(?:amp|#38|#x26);/gi, '&'), base)
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        (url.hostname === 'toomics.com' || url.hostname.endsWith('.toomics.com'))) {
      url.hash = ''
      return url.href
    }
  } catch {
    // 当前页面可能只给了占位图，保留空链接供发现流程处理。
  }
  return ''
}

async function isUsableImage(source: string | Buffer) {
  const size = typeof source === 'string' ? await fs.stat(source).then((stat) => stat.size).catch(() => 0) : source.length
  if (size < minimumPageSize) return false
  const image = await sharp(source).metadata().catch(() => null)
  return (image?.width ?? 0) > 1 && (image?.height ?? 0) > 1
}

async function readImage(body: () => Promise<Buffer>, type: string | null | undefined) {
  const mime = type?.split(';')[0].trim().toLowerCase()
  if (mime && !mime.startsWith('image/') && mime !== 'application/octet-stream') {
    throw new Error(`响应不是图片 (${mime})`)
  }
  const buffer = await body()
  if (!(await isUsableImage(buffer))) throw new Error('响应是空图、占位图或无效图片')
  return buffer
}

/** 同一张图只取一次，最多同时处理两张，浏览器回退在同一个页签依次执行。 */
export async function saveToomicsMetadataImages(
  browser: UseBrowser,
  images: ToomicsMetadataImage[],
  referer: string
) {
  const groups = new Map<string, ToomicsMetadataImage[]>()
  const plannedFiles = new Set<string>()
  for (const image of images) {
    const url = toomicsImageUrl(image.url, referer)
    if (!url || plannedFiles.has(image.file)) continue
    plannedFiles.add(image.file)
    const group = groups.get(url) ?? []
    group.push(image)
    groups.set(url, group)
  }

  const saved = new Map<string, string>()
  const stats = { local: 0, http: 0, browser: 0, failed: 0 }
  const unavailableOrigins = new Set<string>()
  const queue = groups.entries()
  let httpAgent: Promise<Awaited<ReturnType<typeof createToomicsMetadataAgent>> | undefined> | undefined
  let fallbackPage: Promise<Page> | undefined
  let fallbackTail: Promise<void> = Promise.resolve()

  function downloadInBrowser(url: string) {
    const result = fallbackTail.then(async () => {
      fallbackPage ??= browser.new_page().then((page) => {
        if (!page) throw new Error('无法创建补图页签')
        return page
      })
      const page = await fallbackPage
      const response = await page.goto(url, { referer, waitUntil: 'load', timeout: 15_000 })
      if (!response?.ok()) throw new Error(`浏览器补图失败 (${response?.status() ?? '无响应'})`)
      return readImage(() => response.buffer(), response.headers()['content-type'])
    })
    fallbackTail = result.then(() => {}, () => {})
    return result
  }

  async function download(url: string) {
    const origin = new URL(url).origin
    httpAgent ??= createToomicsMetadataAgent().catch(() => undefined)
    const agent = await httpAgent
    if (agent && !unavailableOrigins.has(origin)) {
      try {
        const response = await axios.get<ArrayBuffer>(url, {
          headers: { accept: acceptImage, referer }, httpsAgent: agent,
          proxy: false, maxRedirects: 0, timeout: 8000, responseType: 'arraybuffer',
          signal: AbortSignal.timeout(8_000),
        })
        const type = response.headers['content-type']
        const data = await readImage(async () => Buffer.from(response.data), type)
        stats.http++
        return data
      } catch (error) {
        if (axios.isAxiosError(error) && !error.response) {
          unavailableOrigins.add(origin)
        }
      }
    }
    const data = await downloadInBrowser(url)
    stats.browser++
    return data
  }

  async function saveGroup(url: string, group: ToomicsMetadataImage[]) {
    const pending: string[] = []
    const cached = new Set(group.flatMap((image) => image.cachedFiles ?? []))
    for (const { file, current } of group) {
      if (current && await isUsableImage(file)) {
        cached.add(file)
        saved.set(file, url)
        stats.local++
      } else {
        pending.push(file)
      }
    }
    if (!pending.length) return

    let data: Buffer | undefined
    for (const file of cached) {
      const candidate = await fs.readFile(file).catch(() => undefined)
      if (!candidate || !(await isUsableImage(candidate))) continue
      data = candidate
      break
    }
    const fromCache = !!data
    try {
      data ??= await download(url)
    } catch (error) {
      stats.failed += pending.length
      write_log(`[toomics images] ${path.basename(pending[0])} 下载失败: ${error instanceof Error ? error.message.split('\n')[0].replaceAll(url, '[图片地址]') : '未知错误'}`)
      return
    }
    for (const file of pending) {
      try {
        await fs.mkdir(path.dirname(file), { recursive: true })
        await writeFileAtomically(file, data)
        saved.set(file, url)
        if (fromCache) stats.local++
      } catch (error) {
        stats.failed++
        write_log(`[toomics images] ${path.basename(file)} 保存失败: ${error}`)
      }
    }
  }

  async function work() {
    for (const [url, group] of queue) await saveGroup(url, group)
  }

  try {
    await Promise.all([work(), work()])
  } finally {
    await httpAgent?.then((agent) => agent?.destroy()).catch(() => {})
    await fallbackPage?.then((page) => page.close()).catch(() => {})
  }
  return { saved, ...stats }
}

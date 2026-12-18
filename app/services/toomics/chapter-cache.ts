import { promises as fs } from 'node:fs'
import path from 'node:path'
import { chapterDownloadSuffix, write_log } from '#utils/index'
import { ignoreMissingFile } from '#utils/async-file'
import { publishChapterWithArchives } from '../chapter-archive-repair.js'
import { chapterStorage, storage } from '#services/storage-client'
import type { ChapterImageCountUpdate } from '#services/storage-operations'
import { isCompleteSmallChapterImage, minimumPageSize } from '../chapter-page-audit.js'

type ImageManifest = { chapterUrl: string; imageKeys: string[] }

/** 同一页的下载签名刷新后，仍可以复用已验证的图片。 */
function getImageKey(url: string): string {
  if (!url) return ''
  const image = new URL(url)
  image.searchParams.delete('time')
  image.searchParams.delete('code')
  image.searchParams.delete('tri')
  return image.href
}

export class ToomicsChapterCache {
  private folder: string
  private imagesFolder: string
  private manifestPath: string

  constructor(
    private chapterPath: string,
    private chapterUrl: string
  ) {
    this.folder = `${chapterPath}${chapterDownloadSuffix}`
    this.imagesFolder = path.join(this.folder, 'images')
    this.manifestPath = path.join(this.folder, 'image-urls.json')
  }

  async hasSavedImages(): Promise<boolean> {
    const files = await fs.readdir(this.imagesFolder).catch(ignoreMissingFile)
    return Boolean(files?.length)
  }

  async prepare(urls: string[]): Promise<void> {
    const imageKeys = urls.map(getImageKey)
    const previous = await this.readManifest()
    if (
      previous?.chapterUrl === this.chapterUrl &&
      previous.imageKeys.length === imageKeys.length
    ) {
      for (let index = 0; index < imageKeys.length; index++) {
        const previousKey = previous.imageKeys[index]
        if (!imageKeys[index]) imageKeys[index] = previousKey
        if (imageKeys[index] !== previousKey) {
          await fs.rm(this.imagePath(index), { force: true })
        }
      }
    } else {
      await fs.rm(this.imagesFolder, { recursive: true, force: true })
    }

    await fs.mkdir(this.imagesFolder, { recursive: true })
    const manifest: ImageManifest = { chapterUrl: this.chapterUrl, imageKeys }
    const temporaryPath = `${this.manifestPath}.part`
    await fs.writeFile(temporaryPath, JSON.stringify(manifest))
    await fs.rename(temporaryPath, this.manifestPath)
  }

  async hasImage(index: number, isLast: boolean): Promise<boolean> {
    const filename = this.imagePath(index)
    const file = await fs.stat(filename).catch(ignoreMissingFile)
    if (!file?.isFile() || !file.size) return false
    if (file.size >= minimumPageSize) return true
    if (!isLast) return false
    const buffer = await fs.readFile(filename).catch(ignoreMissingFile)
    return buffer !== undefined && isCompleteSmallChapterImage(buffer)
  }

  async saveImage(index: number, buffer: Buffer): Promise<void> {
    const temporaryPath = path.join(this.folder, `${index}.part`)
    await fs.writeFile(temporaryPath, buffer)
    await fs.rename(temporaryPath, this.imagePath(index))
  }

  async publish(imageCount: number, metadata?: ChapterImageCountUpdate | (() => void), archiveRoot?: string): Promise<void> {
    const options = { archiveRoot, numbered: true, validateSmallLastPage: true }
    if (typeof metadata === 'function') {
      await publishChapterWithArchives(this.imagesFolder, this.chapterPath, imageCount, metadata, options)
    } else {
      await chapterStorage.publish(this.imagesFolder, this.chapterPath, imageCount, metadata, options)
    }
    try {
      await fs.rm(this.folder, { recursive: true, force: true })
    } catch (error) {
      write_log(`[chapter download] 临时目录清理失败 ${this.folder}: ${error}`)
    }
  }

  private imagePath(index: number): string {
    return path.join(this.imagesFolder, `${index.toString().padStart(5, '0')}.jpg`)
  }

  private async readManifest(): Promise<ImageManifest | null> {
    const raw = await fs.readFile(this.manifestPath, 'utf-8').catch(ignoreMissingFile)
    if (raw === undefined) return null
    try {
      const manifest = JSON.parse(raw) as ImageManifest | null
      if (
        Array.isArray(manifest?.imageKeys) &&
        manifest.imageKeys.every((key) => typeof key === 'string')
      ) {
        return manifest
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
    return null
  }
}

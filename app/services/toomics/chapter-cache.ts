import fs from 'node:fs'
import path from 'node:path'
import { chapterDownloadSuffix, write_log } from '#utils/index'
import { publishChapterWithArchives } from '../chapter-archive-repair.js'
import { minimumPageSize } from '../chapter-page-audit.js'

export { minimumPageSize } from '../chapter-page-audit.js'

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
    fs.mkdirSync(this.folder, { recursive: true })
  }

  hasSavedImages(): boolean {
    return fs.existsSync(this.imagesFolder) && fs.readdirSync(this.imagesFolder).length > 0
  }

  prepare(urls: string[]): void {
    const imageKeys = urls.map(getImageKey)
    const previous = this.readManifest()
    if (
      previous?.chapterUrl === this.chapterUrl &&
      previous.imageKeys.length === imageKeys.length
    ) {
      for (let index = 0; index < imageKeys.length; index++) {
        const previousKey = previous.imageKeys[index]
        if (!imageKeys[index]) imageKeys[index] = previousKey
        if (imageKeys[index] !== previousKey) {
          fs.rmSync(this.imagePath(index), { force: true })
        }
      }
    } else {
      fs.rmSync(this.imagesFolder, { recursive: true, force: true })
    }

    fs.mkdirSync(this.imagesFolder, { recursive: true })
    const manifest: ImageManifest = { chapterUrl: this.chapterUrl, imageKeys }
    const temporaryPath = `${this.manifestPath}.part`
    fs.writeFileSync(temporaryPath, JSON.stringify(manifest))
    fs.renameSync(temporaryPath, this.manifestPath)
  }

  hasImage(index: number): boolean {
    const file = fs.statSync(this.imagePath(index), { throwIfNoEntry: false })
    return Boolean(file?.isFile() && file.size >= minimumPageSize)
  }

  saveImage(index: number, buffer: Buffer): void {
    const temporaryPath = path.join(this.folder, `${index}.part`)
    fs.writeFileSync(temporaryPath, buffer)
    fs.renameSync(temporaryPath, this.imagePath(index))
  }

  async publish(imageCount: number, beforePublish?: () => void, archiveRoot?: string): Promise<void> {
    await publishChapterWithArchives(this.imagesFolder, this.chapterPath, imageCount, beforePublish, {
      archiveRoot,
      numbered: true,
    })
    try {
      fs.rmSync(this.folder, { recursive: true, force: true })
    } catch (error) {
      write_log(`[chapter download] 临时目录清理失败 ${this.folder}: ${error}`)
    }
  }

  private imagePath(index: number): string {
    return path.join(this.imagesFolder, `${index.toString().padStart(5, '0')}.jpg`)
  }

  private readManifest(): ImageManifest | null {
    if (!fs.existsSync(this.manifestPath)) return null
    const raw = fs.readFileSync(this.manifestPath, 'utf-8')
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

import fs from 'node:fs'
import path from 'node:path'
import { BaseCommand, args, flags } from '@adonisjs/core/ace'
import { appendImageAuditLog } from '#utils/image-audit-log'
import { auditChapterImages, configuredAuditLibraries, type ImageAuditSite } from './image-audit.js'

export abstract class ImageAuditCommand extends BaseCommand {
  protected abstract site: ImageAuditSite

  @args.string({ description: '漫画目录或库目录，省略时使用站点配置', required: false })
  declare directory?: string

  @flags.boolean({ description: '将指定目录视为单部漫画' })
  declare manga: boolean

  @flags.boolean({ description: '标记缺图目录，并重建或删除确认缺图的 ZIP' })
  declare deleteMissingArchives: boolean

  @flags.boolean({ description: '输出 JSON 结果' })
  declare json: boolean

  async run() {
    const directory = this.directory ? path.resolve(this.directory) : undefined
    const libraries = directory
      ? [
          [
            {
              directory,
              role: 'download' as const,
              singleManga:
                this.manga ||
                fs.existsSync(path.join(directory, '.smanga', 'meta.json')) ||
                fs.existsSync(path.join(`${directory}-smanga-info`, 'meta.json')),
            },
          ],
        ]
      : configuredAuditLibraries(this.site)

    const messages: string[] = []
    const summary = await auditChapterImages(this.site, libraries, {
      deleteMissingArchives: Boolean(this.deleteMissingArchives),
      log: (message) => {
        appendImageAuditLog(message)
        if (this.json) messages.push(message)
        else console.log(message)
      },
    })
    if (this.json) console.log(JSON.stringify({ summary, messages }, null, 2))
    this.exitCode = summary.incomplete > 0 ? 1 : summary.errors > 0 ? 2 : 0
  }
}

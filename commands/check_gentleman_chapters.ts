import { ImageAuditCommand } from '#services/image-audit-command'

export default class CheckGentlemanChapters extends ImageAuditCommand {
  static commandName = 'gentleman:check'
  static description = '按元数据离线检查 Gentleman 章节目录和 ZIP'
  protected site = 'gentleman' as const
}

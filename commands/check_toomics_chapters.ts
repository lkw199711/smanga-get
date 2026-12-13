import { ImageAuditCommand } from '#services/image-audit-command'

export default class CheckToomicsChapters extends ImageAuditCommand {
  static commandName = 'toomics:check'
  static description = '按元数据离线检查 Toomics 章节目录和 ZIP'
  protected site = 'toomics' as const
}

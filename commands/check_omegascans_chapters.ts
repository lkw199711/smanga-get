import { ImageAuditCommand } from '#services/image-audit-command'

export default class CheckOmegaScansChapters extends ImageAuditCommand {
  static commandName = 'omegascans:check'
  static description = '按元数据离线检查 OmegaScans 章节目录和 ZIP'
  protected site = 'omegascans' as const
}

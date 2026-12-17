import type { HttpContext } from '@adonisjs/core/http'
import { get_log, get_log_by_date, clear_log, list_log_dates } from '#utils/index'
import { listImageAuditLogDates, readImageAuditLog } from '#utils/image-audit-log'

function parseLogContent(content: string) {
    const lines = content.split(/\r?\n/)
    if (lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop()
    }
    return lines.reverse()
}

export default class LogsController {
    async clear() {
        await clear_log()
        return {
            code: 200,
            message: 'Log cleared successfully',
        }
    }

    async get({ request }: HttpContext) {
        const query = request.qs()
        const date = typeof query.date === 'string' ? query.date : undefined
        if (query.category === 'image-audit') return parseLogContent(await readImageAuditLog(date))
        const content = await (date ? get_log_by_date(date) : get_log())
        return parseLogContent(content)
    }

    dates({ request }: HttpContext) {
        if (request.qs().category === 'image-audit') return listImageAuditLogDates()
        return list_log_dates()
    }
}

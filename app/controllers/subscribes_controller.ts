import type { HttpContext } from '@adonisjs/core/http'
import { mangaTask } from '#api/task'
import { write_log } from '#utils/index'
import { storage } from '#services/storage-client'
import { isToomicsManga, positiveMangaId } from '#utils/source-manga-identity'
import { isRepairFileName } from '#utils/chapter-repair'
import type { ChapterRepairSelection } from '#type/index.js'
import {
    clearSubscriptionIssues,
    createSubscriptionRepairTask,
    getSubscriptionIssues,
    isDashboardSite,
    listSubscriptionDashboard,
} from '#services/subscription-dashboard'

export default class SubscribesController {
    get() {
        return storage('subscribe_read')
    }

    async dashboard({ request }: HttpContext) {
        const site = request.input('site')
        if (!isDashboardSite(site)) return { code: 400, message: '请选择漫画站点' }
        const mode = request.input('mode')
        const page = Math.max(1, Math.trunc(Number(request.input('page')) || 1))
        const keyword = request.input('keyword')
        return {
            code: 200,
            data: await listSubscriptionDashboard(site, mode === 'subscribed' || mode === 'issues' ? mode : 'all',
                page, typeof keyword === 'string' ? keyword : undefined),
        }
    }

    async issues({ request }: HttpContext) {
        const site = request.input('site')
        // Book keys can contain commas, which AdonisJS parses as array separators.
        const keys = new URLSearchParams(request.parsedUrl.query ?? '').getAll('key')
        const [key] = keys
        if (!isDashboardSite(site) || keys.length !== 1 || !key) return { code: 400, message: '漫画参数无效' }
        const data = await getSubscriptionIssues(site, key)
        if (!data) return { code: 404, message: '漫画记录已更新，请刷新列表' }
        return { code: 200, data }
    }

    async clearIssues({ request }: HttpContext) {
        const site = request.input('site')
        const key = request.input('key')
        const chapters: unknown = request.input('chapters')
        if (!isDashboardSite(site) || typeof key !== 'string' || !Array.isArray(chapters) || !chapters.length ||
            !chapters.every((chapter): chapter is ChapterRepairSelection =>
                chapter && isRepairFileName(chapter.name) && typeof chapter.backupId === 'string' && /^[0-9a-f-]{36}$/.test(chapter.backupId)
            ) || new Set(chapters.map(({ name }) => name)).size !== chapters.length) {
            return { code: 400, message: '请选择要清除标记的章节' }
        }
        try {
            return { code: 200, data: await clearSubscriptionIssues(site, key, chapters) }
        } catch (error) {
            return { code: 409, message: error instanceof Error ? error.message : '清除标记失败' }
        }
    }

    async repair({ request }: HttpContext) {
        const site = request.input('site')
        const key = request.input('key')
        const chapters: unknown = request.input('chapters')
        if (!isDashboardSite(site) || typeof key !== 'string' || !Array.isArray(chapters) ||
            !chapters.length || !chapters.every((chapter) => typeof chapter === 'string' && chapter.length > 0)) {
            return { code: 400, message: '请选择要补缺的章节' }
        }
        try {
            const task = await createSubscriptionRepairTask(site, key, chapters)
            const result = mangaTask.enqueueSelectedChapterRepair(task)
            if (result.conflict) return { code: 409, message: '这部漫画已有补缺任务，请完成后再提交其他章节', data: result }
            return { code: 200, data: result }
        } catch (error) {
            return { code: 400, message: error instanceof Error ? error.message : '补缺入队失败' }
        }
    }

    async add({ request }: HttpContext) {
        const input = request.all()
        const { website, langTag, moveEndSubscribe } = input
        const submittedUrl = input.mangaUrl || input.url
        const url = typeof submittedUrl === 'string' ? submittedUrl.trim() : undefined
        let { id, name, series_slug } = input
        if (!isToomicsManga(website) && !['bilibili', 'gentleman', 'omegascans'].includes(website)) {
            return { code: 400, message: 'Invalid website' }
        }
        if (website === 'omegascans') {
            const slug = typeof url === 'string'
                ? url.match(/^https?:\/\/(?:www\.)?omegascans\.org\/(?:comics|series)\/([\w-]+)\/?(?:[?#].*)?$/i)?.[1]
                : undefined
            const known = positiveMangaId(id) ? await storage('getCatalogManga', website, id)
                : slug ? await storage('findOmegaCatalogSlug', slug) : undefined
            id = known?.id ?? positiveMangaId(id)
            name = name || known?.name
            series_slug = known?.slug ?? slug ?? series_slug
        }

        if ((typeof id !== 'number' && typeof id !== 'string') || id === '' || typeof name !== 'string' || !name.trim()) {
            return {
                code: 400,
                message: 'Missing parameters',
            }
        }

        const subscription = { website, id, name, url, langTag, series_slug, moveEndSubscribe }
        if (!(await storage('subscribe_add', subscription))) {
            return {
                code: 400,
                message: 'Subscribe already exists',
            }
        }

        mangaTask.enqueueSubscriptionDownload(subscription)
        write_log(`[subscribe]${website} ${id} ${name} 订阅添加成功`)

        return {
            code: 200,
            message: 'Subscribe added successfully',
        }
    }

    async reorder({ request }: HttpContext) {
        const { subscribes } = request.all()

        if (!Array.isArray(subscribes)) {
            return {
                code: 400,
                message: '订阅排序参数无效',
            }
        }

        const nextSubscribes = await storage('subscribe_reorder', subscribes)

        return {
            code: 200,
            message: '订阅顺序已更新',
            subscribes: nextSubscribes,
        }
    }

    async remove({ request }: HttpContext) {
        const { website, id, name, url, mangaUrl, langTag } = request.all()

        if (!website || id === null || id === undefined || id === '') {
            return {
                code: 400,
                message: 'Missing parameters',
            }
        }

        const removed = await storage('subscribe_remove', { website, id, name, url: url || mangaUrl, langTag })
        if (removed) mangaTask.removeSubscriptionDownload(removed)

        write_log(`[subscribe]${website} ${id} 订阅删除成功`)

        return {
            code: 200,
            message: 'Subscribe removed successfully',
        }
    }

    async clear() {
        await storage('subscribe_clear')

        return {
            code: 200,
            message: 'Subscribe cleared successfully',
        }
    }
}

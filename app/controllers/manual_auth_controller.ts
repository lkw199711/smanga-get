import type { HttpContext } from '@adonisjs/core/http'
import { UseBrowser } from '#api/browser'
import { getTaskQueue, mangaTask } from '#api/task'
import {
  GENTLEMAN_AUTH_CHECK_URL,
  probeGentlemanAccess,
} from '#services/gentleman-auth'
import { write_log } from '#utils/index'

const targetUrls: Record<string, string> = {
  toomics: 'https://toomics.com/sc',
  'toomics-sc': 'https://toomics.com/sc',
  'toomics-tc': 'https://toomics.com/tc',
  bilibili: 'https://manga.bilibili.com',
  omegascans: 'https://omegascans.org',
  gentleman: GENTLEMAN_AUTH_CHECK_URL,
}

type ManualAuthSession = { browser: UseBrowser; finishing: boolean }
const manualAuthSessions = new Map<string, ManualAuthSession>()

function releaseSession(website: string, session: ManualAuthSession, authenticated = false) {
  if (manualAuthSessions.get(website) !== session) return false
  manualAuthSessions.delete(website)
  return mangaTask.endManualAuth(getTaskQueue(website), authenticated)
}

function getWebsite(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : 'toomics-sc'
}

export default class ManualAuthController {
  get() {
    return { websites: [...manualAuthSessions.keys()] }
  }

  async start({ request, response }: HttpContext) {
    const website = getWebsite(request.input('website'))
    let session: ManualAuthSession | undefined
    let reserved = false
    try {
      const requestedUrl = request.input('url')
      const url = typeof requestedUrl === 'string' && requestedUrl.trim()
        ? requestedUrl.trim()
        : targetUrls[website]

      if (!Object.hasOwn(targetUrls, website)) {
        return response.status(400).json({
          code: 400,
          message: `不支持的手动认证站点: ${website}`,
        })
      }

      if (!mangaTask.beginManualAuth(getTaskQueue(website))) {
        return response.status(409).json({
          code: 409,
          message: '站点正在使用浏览器，或当前没有空闲名额，请稍后重试',
        })
      }
      reserved = true

      const browser = new UseBrowser({ website })
      session = { browser, finishing: false }
      manualAuthSessions.set(website, session)
      await browser.start_manual_auth(url)
      const activeSession = session
      if (!browser.browser?.connected) throw new Error('手动认证窗口已关闭')
      browser.browser.once('disconnected', () => {
        if (!activeSession.finishing) releaseSession(website, activeSession)
      })
      write_log(`[manual auth] ${website} 手动认证已打开: ${url}`)

      return {
        code: 200,
        message: `${website} 手动认证窗口已打开`,
        data: { website, url },
      }
    } catch (e: any) {
      if (session) {
        session.finishing = true
        await session.browser.close().catch(() => {})
        releaseSession(website, session)
      } else if (reserved) {
        mangaTask.endManualAuth(getTaskQueue(website))
      }
      return response.status(500).json({
        code: 500,
        message: `打开手动认证失败: ${e.message}`,
      })
    }
  }

  async finish({ request, response }: HttpContext) {
    const website = getWebsite(request.input('website'))
    const session = manualAuthSessions.get(website)
    if (!session || session.finishing) {
      return response.status(400).json({
        code: 400,
        message: `${website} 没有可以完成的手动认证`,
      })
    }
    session.finishing = true
    try {
      const { browser } = session

      if (website === 'gentleman') {
        const result = await probeGentlemanAccess(browser)
        if (result.state !== 'authenticated') {
          const message = result.state === 'login-required'
            ? '尚未登录 Gentleman 韩漫模块，请在已打开的浏览器中完成登录后再点击“完成操作”'
            : `无法确认 Gentleman 登录状态: ${result.reason}`

          return response.status(409).json({
            code: 409,
            message,
          })
        }
      }

      await browser.finish_manual_auth()
      const resumed = releaseSession(website, session, website !== 'toomics-sc' && website !== 'toomics-tc')
      write_log(`[manual auth] ${website} cookie 已保存并关闭浏览器`)

      return {
        code: 200,
        message: resumed
          ? `${website} cookie 已保存，暂停任务已恢复`
          : `${website} cookie 已保存`,
        data: { resumed },
      }
    } catch (e: any) {
      return response.status(500).json({
        code: 500,
        message: `完成手动认证失败: ${e.message}`,
      })
    } finally {
      session.finishing = false
      if (!session.browser.browser?.connected) releaseSession(website, session)
    }
  }
}

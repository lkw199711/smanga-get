import { test } from '@japa/runner'
import fs from 'node:fs'
import path from 'node:path'
import { mock } from 'node:test'
import { UseBrowser, toomicsBrowser } from '#api/browser'
import ToomicsAll from '#services/toomics-all'
import ToomicsDayUpdate from '#services/toomics-update'
import { ToomicsBrowserSession } from '#services/toomics/browser-session'
import { getTestDataFile, resetTestDataDir } from '#tests/helpers/test_data_dir'
import { readCookieText, removeCookieFile, writeCookieFile } from '#utils/cookie-file'

test('Cookie writes, reads and removals keep their order on each file', async ({ assert }) => {
  const directory = await fs.promises.mkdtemp(path.join(resetTestDataDir(), 'cookie-order-'))
  const first = path.join(directory, 'first.json')
  const second = path.join(directory, 'second.json')
  try {
    const save = writeCookieFile(first, [{ name: 'page', value: '1' }])
    const firstRead = readCookieText(first)
    const remove = removeCookieFile(first)
    const removedRead = readCookieText(first)
    const resave = writeCookieFile(first, [{ name: 'page', value: '2' }])
    const independent = writeCookieFile(second, [{ name: 'page', value: 'separate' }])
    await Promise.all([save, remove, resave, independent])
    assert.deepEqual(JSON.parse((await firstRead)!), [{ name: 'page', value: '1' }])
    assert.isUndefined(await removedRead)
    assert.deepEqual(JSON.parse((await readCookieText(first))!), [{ name: 'page', value: '2' }])
    assert.deepEqual(JSON.parse((await readCookieText(second))!), [{ name: 'page', value: 'separate' }])
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true })
  }
})

function makePage() {
  const listeners = new Map<string, Function[]>()

  return {
    async setExtraHTTPHeaders() {},
    async evaluateOnNewDocument() {},
    async setRequestInterception() {},
    on(event: string, listener: Function) {
      listeners.set(event, [...(listeners.get(event) || []), listener])
      return this
    },
  }
}

test.group('browser lifecycle', () => {
  test('关闭图片加载时会在请求层中断图片流量', async ({ assert }) => {
    const manager = new UseBrowser({ website: 'unit-test' })
    let aborted = 0
    let continued = 0
    const request = {
      resourceType: () => 'image',
      url: () => 'https://example.test/cover.jpg',
      abort: async () => {
        aborted++
      },
      continue: async () => {
        continued++
      },
    }

    manager.set_image_loading_enabled(false)
    await (manager as any).handleRequest({}, request)

    assert.equal(aborted, 1)
    assert.equal(continued, 0)

    manager.set_image_loading_enabled(true)
    await (manager as any).handleRequest({}, request)

    assert.equal(aborted, 1)
    assert.equal(continued, 1)
  })

  test('只拦截指定页面的图片请求', async ({ assert }) => {
    const manager = new UseBrowser({ website: 'unit-test' })
    const chapterPage = makePage()
    const downloadPage = makePage()
    const otherBlockedPage = makePage()
    const actions: string[] = []

    const request = (resourceType: string) => ({
      resourceType: () => resourceType,
      url: () => 'https://example.test/resource',
      abort: async () => actions.push(`abort ${resourceType}`),
      continue: async () => actions.push(`continue ${resourceType}`),
    })
    manager.block_images_on_page(chapterPage as any)
    manager.block_images_on_page(otherBlockedPage as any)
    for (const [page, resourceType] of [
      [chapterPage, 'image'],
      [chapterPage, 'document'],
      [chapterPage, 'script'],
      [downloadPage, 'image'],
    ] as const) {
      await (manager as any).handleRequest(page, request(resourceType))
    }
    manager.allow_images_on_page(chapterPage as any)
    await (manager as any).handleRequest(chapterPage, request('image'))
    await (manager as any).handleRequest(otherBlockedPage, request('image'))

    assert.deepEqual(actions, [
      'abort image',
      'continue document',
      'continue script',
      'continue image',
      'continue image',
      'abort image',
    ])
  })

  test('close 会在等待 Chromium 退出前清空浏览器引用', async ({ assert }) => {
    const manager = new UseBrowser({ website: 'unit-test' })
    let releaseClose!: () => void
    let closeCalled = false
    const closing = new Promise<void>((resolve) => {
      releaseClose = resolve
    })

    manager.browser = {
      connected: true,
      async close() {
        closeCalled = true
        await closing
      },
    } as any

    const closePromise = manager.close()

    assert.isNull(manager.browser)
    assert.isTrue(closeCalled)

    releaseClose()
    await closePromise
  })

  test('Toomics 登录检查禁图，重新登录前恢复图片并刷新页面', async ({ assert }) => {
    const actions: string[] = []
    const session = new ToomicsBrowserSession({ langTag: 'tc', userName: '', passWord: '', config: {} })
    const previousBrowser = toomicsBrowser.browser
    toomicsBrowser.browser = { connected: true } as any
    const mocks = [
      mock.method(toomicsBrowser, 'get_cookie', async () => {}),
      mock.method(toomicsBrowser, 'save_cookie', async () => {}),
      mock.method(toomicsBrowser, 'new_page', async () => ({
        async goto() { actions.push('打开首页') },
        async content() {
          return 'flex h-11 w-full items-center justify-center rounded-lg bg-white px-4 text-base font-bold text-gray-900'
        },
        async reload() { actions.push('刷新页面') },
        async close() {},
      })),
      mock.method(toomicsBrowser, 'block_images_on_page', () => actions.push('禁图')),
      mock.method(toomicsBrowser, 'allow_images_on_page', () => actions.push('恢复图片')),
      mock.method(session as any, 'performLogin', async () => { actions.push('登录') }),
    ]
    try {
      const expected = ['禁图', '打开首页', '恢复图片', '刷新页面', '登录']
      assert.isTrue(await session.init())
      assert.isTrue(await session.init())
      assert.deepEqual(actions, [...expected, ...expected])
    } finally {
      mocks.forEach((method) => method.mock.restore())
      toomicsBrowser.browser = previousBrowser
    }
  })

  test('Toomics 排行榜跳转前的首页和正式排行榜均禁图', async ({ assert }) => {
    const actions: string[] = []
    const page = {
      async goto(url: string) { actions.push(url) },
      async waitForSelector() {},
      async waitForNavigation() {},
      async evaluate() {},
    }
    const mocks = [
      mock.method(toomicsBrowser, 'block_images_on_page', () => actions.push('禁图')),
      mock.method(toomicsBrowser, 'allow_images_on_page', () => actions.push('恢复图片')),
      mock.method(toomicsBrowser, 'save_cookie', async () => {}),
    ]
    try {
      await (new ToomicsAll('tc') as any).loadRankingPage(page)
      assert.deepEqual(actions, ['禁图', 'https://toomics.com/', 'https://toomics.com/tc/webtoon/ranking'])
    } finally {
      mocks.forEach((method) => method.mock.restore())
    }
  })

  test('Toomics 连载自动扫描禁图，人工等待打开时保留图片', async ({ assert }) => {
    const actions: string[] = []
    const task = new ToomicsDayUpdate('unit-image-policy')
    const previousBrowser = toomicsBrowser.browser
    toomicsBrowser.browser = { connected: true } as any
    let manualOnNavigation = false
    const mocks = [
      mock.method(toomicsBrowser, 'get_cookie', async () => {}),
      mock.method(toomicsBrowser, 'save_cookie', async () => {}),
      mock.method(toomicsBrowser, 'block_images_on_page', () => actions.push('禁图')),
      mock.method(toomicsBrowser, 'allow_images_on_page', () => actions.push('恢复图片')),
      mock.method(toomicsBrowser, 'new_page', async () => ({
        async goto() {
          actions.push('打开连载列表')
          task.waiting = manualOnNavigation
        },
        async reload() {
          actions.push('刷新连载列表')
          task.waiting = false
        },
        async waitForSelector() {},
        async evaluate() { return [] },
        async close() {},
      })),
    ]
    try {
      task.waiting = false
      await assert.rejects(() => task.start(), /扫描结果为空/)
      task.waiting = true
      await assert.rejects(() => task.start(), /扫描结果为空/)
      manualOnNavigation = true
      await assert.rejects(() => task.start(), /扫描结果为空/)
      assert.deepEqual(actions, [
        '禁图', '打开连载列表',
        '打开连载列表',
        '禁图', '打开连载列表', '恢复图片', '刷新连载列表',
      ])
    } finally {
      mocks.forEach((method) => method.mock.restore())
      toomicsBrowser.browser = previousBrowser
    }
  })

  test('new_page 遇到已断开的 Browser 引用时会重新启动并恢复 cookie', async ({ assert }) => {
    const manager = new UseBrowser({ website: 'unit-test' })
    const page = makePage()
    let initCount = 0
    let cookieCount = 0
    let newPageCount = 0

    manager.browser = {
      connected: false,
      async close() {},
    } as any
    manager.init = async () => {
      initCount++
      manager.browser = {
        connected: true,
        async newPage() {
          newPageCount++
          return page
        },
        async close() {},
      } as any
    }
    manager.get_cookie = async () => {
      cookieCount++
    }

    const result = await manager.new_page()

    assert.equal(result, page)
    assert.equal(initCount, 1)
    assert.equal(cookieCount, 1)
    assert.equal(newPageCount, 1)
  })

  test('Toomics 缓存写盘期间可使用内存图片，落盘完成后才响应缓存请求', async ({ assert }) => {
    resetTestDataDir()
    const directory = await fs.promises.mkdtemp(getTestDataFile('browser-cache-'))
    const cacheDir = mock.method(toomicsBrowser as any, 'getCacheDir', () => directory)
    const writeStarted = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<void>()
    const writeFile = fs.promises.writeFile
    const writeMock = mock.method(
      fs.promises,
      'writeFile',
      async (...args: Parameters<typeof writeFile>) => {
        const [file] = args
        if (typeof file === 'string' && path.dirname(file) === directory) {
          writeStarted.resolve()
          await releaseWrite.promise
        }
        await writeFile(...args)
      }
    )
    const url = 'https://example.test/cover.jpg'
    const buffer = Buffer.from('cover')
    const page = { url: () => 'https://example.test/detail/book' }
    const actions: string[] = []
    const request = {
      resourceType: () => 'image',
      url: () => url,
      abort: async () => { actions.push('blocked') },
      continue: async () => { actions.push('network') },
      respond: async ({ body }: { body: Buffer }) => { actions.push(body.toString()) },
    }
    const cacheWrite = (toomicsBrowser as any).handleImageResponse(page, {
      request: () => request,
      ok: () => true,
      status: () => 200,
      headers: () => ({ 'content-type': 'image/jpeg' }),
      buffer: async () => buffer,
      url: () => url,
    })

    try {
      await writeStarted.promise
      assert.deepEqual(toomicsBrowser.buffs[url], buffer)
      await (toomicsBrowser as any).handleRequest(page, request)
      assert.deepEqual(actions, ['network'])

      releaseWrite.resolve()
      await cacheWrite
      await (toomicsBrowser as any).handleRequest(page, request)
      assert.deepEqual(actions, ['network', 'cover'])

      toomicsBrowser.block_images_on_page(page as any)
      await (toomicsBrowser as any).handleRequest(page, request)
      assert.deepEqual(actions, ['network', 'cover', 'blocked'])
    } finally {
      releaseWrite.resolve()
      await cacheWrite
      writeMock.mock.restore()
      cacheDir.mock.restore()
      toomicsBrowser.clear_buffs()
      await fs.promises.rm(directory, { recursive: true, force: true })
    }
  })
})

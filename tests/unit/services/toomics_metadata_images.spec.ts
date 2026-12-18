import fs from 'node:fs/promises'
import path from 'node:path'
import { mock } from 'node:test'
import axios from 'axios'
import sharp from 'sharp'
import { test } from '@japa/runner'
import type { UseBrowser } from '#api/browser'
import { toomicsBrowser } from '#api/browser'
import { ToomicsMetaFetcher } from '#services/toomics/meta-fetcher'
import { saveToomicsMetadataImages } from '#services/toomics/metadata-images'
import { getTestDataRoot } from '#tests/helpers/test_data_dir'

const referer = 'https://toomics.com/tc/webtoon/ranking'
const asset = (name: string) => `https://thumb-g1.toomics.com/${name}.jpg`
const jpeg = (background: string) => sharp({ create: { width: 40, height: 40, channels: 3, background } }).jpeg().toBuffer()
const wait = () => new Promise<void>((resolve) => setTimeout(resolve, 10))

test('Toomics metadata images deduplicate URLs, save at most two at once, and reuse one fallback tab', async ({ assert }) => {
  const root = await fs.mkdtemp(path.join(getTestDataRoot(), 'toomics-assets-'))
  const file = (name: string) => path.join(root, name + '.jpg')
  const image = await jpeg('blue')
  const original = await jpeg('red')
  const requests: string[] = []
  const fallbackRequests: string[] = []
  let active = 0
  let maxActive = 0
  let tabs = 0
  let closed = 0
  const response = mock.method(axios, 'get', async (url: string) => {
    requests.push(url)
    maxActive = Math.max(maxActive, ++active)
    try {
      await wait()
      return url.includes('fallback') || url === asset('fail')
        ? { data: Buffer.from('access page'), headers: { 'content-type': 'text/html' } }
        : { data: image, headers: { 'content-type': 'image/jpeg' } }
    } finally {
      active--
    }
  })
  const browser = {
    async new_page() {
      tabs++
      return {
        async goto(url: string) {
          fallbackRequests.push(url)
          assert.isAtMost(++active, 2)
          assert.equal(this.inFlight++, 0)
          await wait()
          this.inFlight--
          active--
          return {
            ok: () => url !== asset('fail'), status: () => 403,
            headers: () => ({ 'content-type': 'image/jpeg' }), buffer: async () => image,
          }
        },
        inFlight: 0,
        async close() { closed++ },
      }
    },
  } as unknown as UseBrowser

  try {
    await fs.writeFile(file('old'), original)
    await fs.writeFile(file('existing'), image)
    await fs.writeFile(file('broken'), Buffer.alloc(450, 0x41))
    const results = await saveToomicsMetadataImages(browser, [
      { url: asset('public'), file: file('new'), current: false },
      { url: asset('public'), file: file('alias'), current: false },
      { url: asset('broken'), file: file('broken'), current: true },
      { url: asset('cached'), file: file('existing'), current: true },
      { url: asset('cached-copy'), file: file('cache-copy'), current: false, cachedFiles: [file('existing')] },
      { url: asset('fallback-1'), file: file('fallback-1'), current: false },
      { url: asset('fallback-2'), file: file('fallback-2'), current: false },
      { url: asset('fail'), file: file('old'), current: false },
    ], referer)

    assert.equal(maxActive, 2)
    assert.sameMembers(requests, ['public', 'broken', 'fallback-1', 'fallback-2', 'fail'].map(asset))
    assert.sameMembers(fallbackRequests, ['fallback-1', 'fallback-2', 'fail'].map(asset))
    assert.equal(tabs, 1)
    assert.equal(closed, 1)
    assert.include(results, { local: 2, http: 2, browser: 2, failed: 1 })
    assert.equal(results.saved.size, 7)
    assert.deepEqual(await fs.readFile(file('alias')), image)
    assert.deepEqual(await fs.readFile(file('broken')), image)
    assert.deepEqual(await fs.readFile(file('old')), original)
  } finally {
    response.mock.restore()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('Toomics detail preserves old files and chapter counts, then retries only an unpublished image', async ({ assert }) => {
  const root = await fs.mkdtemp(path.join(getTestDataRoot(), 'toomics-detail-assets-'))
  const metadataFolder = path.join(root, '.smanga')
  const metadataFile = path.join(metadataFolder, 'meta.json')
  const sourceFile = path.join(metadataFolder, 'image-sources.json')
  const bannerFile = path.join(metadataFolder, 'banner.jpg')
  const oldBanner = asset('old-banner')
  const nextBanner = asset('new-banner')
  const oldImage = await jpeg('red')
  const newImage = await jpeg('blue')
  const chapter = { name: 'Chapter 1', url: 'https://toomics.com/tc/webtoon/detail/toon/1/ep/1', date: '2026-12-18',
    isFree: true, cover: asset('old-chapter'), imageCount: 14 }
  const observed = { title: 'Book', author: '', finished: false, audlt: false, describe: '', banner: nextBanner,
    cover: asset('main-cover'), bannerBackground: '' }
  const previous = { ...observed, banner: oldBanner, banners: [oldBanner], chapters: [chapter] }
  const currentChapter = { ...chapter, cover: asset('new-chapter'), imageCount: undefined }
  const requests: string[] = []
  let bannerAvailable = false
  const http = mock.method(axios, 'get', async (url: string) => {
    requests.push(url)
    return url === nextBanner && !bannerAvailable
      ? { data: Buffer.from('not an image'), headers: { 'content-type': 'text/html' } }
      : { data: newImage, headers: { 'content-type': 'image/jpeg' } }
  })
  const tab = mock.method(toomicsBrowser, 'new_page', async () => ({
    async goto() { return { ok: () => false, status: () => 403 } },
    async close() {},
  }))
  try {
    await fs.mkdir(metadataFolder)
    await fs.writeFile(metadataFile, JSON.stringify(previous))
    await fs.writeFile(bannerFile, oldImage)
    await fs.writeFile(path.join(metadataFolder, 'banner0.jpg'), oldImage)
    await fs.writeFile(path.join(metadataFolder, 'cover.jpg'), oldImage)
    await fs.writeFile(path.join(root, 'Chapter 1.jpg'), oldImage)
    const fetcher = new ToomicsMetaFetcher({ langTag: 'tc', mangaId: 87654321, mangaName: 'Book', downloadPath: root,
      config: {}, adult: false, scrollStep: 400, scrollDelay: 0 })
    const save = () => (fetcher as any).saveMetadata(observed, [currentChapter], root, referer)
    const meta = await save()

    assert.deepEqual(await fs.readFile(bannerFile), oldImage)
    assert.deepEqual(await fs.readFile(path.join(root, 'Chapter 1.jpg')), newImage)
    assert.equal(meta.banner, nextBanner)
    assert.equal(meta.chapters[0].imageCount, 14)
    assert.deepEqual(meta.banners, [oldBanner, nextBanner])
    assert.equal(JSON.parse(await fs.readFile(sourceFile, 'utf8'))['.smanga/banner.jpg'], oldBanner)
    assert.sameMembers(requests, [nextBanner, currentChapter.cover])

    requests.length = 0
    bannerAvailable = true
    await save()
    assert.deepEqual(requests, [nextBanner])
    assert.deepEqual(await fs.readFile(bannerFile), newImage)
    assert.deepEqual(await fs.readFile(path.join(metadataFolder, 'banner0.jpg')), oldImage)
    assert.deepEqual(await fs.readFile(path.join(metadataFolder, 'banner1.jpg')), newImage)
    assert.equal(JSON.parse(await fs.readFile(sourceFile, 'utf8'))['.smanga/banner.jpg'], nextBanner)

    requests.length = 0
    await save()
    assert.deepEqual(requests, [])
  } finally {
    http.mock.restore()
    tab.mock.restore()
    await fs.rm(root, { recursive: true, force: true })
  }
})

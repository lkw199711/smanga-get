import type { Page } from 'rebrowser-puppeteer'

type ViewerImage = { index: number; url: string; isLast: boolean }

export async function readToomicsViewerImages(page: Page): Promise<ViewerImage[]> {
  return await page.evaluate(() => {
    const doc = (globalThis as any).document
    const elements = doc.querySelectorAll('#viewer-img img[id^="set_image_"]')
    return Array.from(elements, (image: any) => {
      const src = image.getAttribute('src') || ''
      const source = !src || src.startsWith('data:image') ? image.getAttribute('data-src') : src
      let url = ''
      if (source) {
        try {
          const resolved = new URL(source, doc.baseURI)
          if (resolved.protocol === 'https:' || resolved.protocol === 'http:') url = resolved.href
        } catch {
          // 页码仍有效，下载器会把无法解析的图片链接视为缺页。
        }
      }
      const index = image.id.slice('set_image_'.length)
      return {
        index: /^\d+$/.test(index) ? Number(index) : -1,
        url,
        isLast: image.classList.contains('last_image'),
      }
    })
  })
}

export function hasCompleteToomicsImageList(images: ViewerImage[]): boolean {
  return (
    images.length > 0 &&
    images.every(
      (image, index) => image.index === index && image.isLast === (index === images.length - 1)
    )
  )
}

import type { Page } from 'rebrowser-puppeteer'

type ViewerImage = { index: number; url: string; isLast: boolean }

export async function readToomicsViewerImages(page: Page): Promise<ViewerImage[]> {
  return await page.evaluate(() => {
    const doc = (globalThis as any).document
    const elements = doc.querySelectorAll('#viewer-img img[id^="set_image_"]')
    return Array.from(elements, (image: any) => {
      let url = ''
      for (const attribute of ['data-src', 'src']) {
        const source = image.getAttribute(attribute)?.trim()
        if (!source) continue
        try {
          const resolved = new URL(source, doc.baseURI)
          if (resolved.protocol === 'https:' || resolved.protocol === 'http:') {
            url = resolved.href
            break
          }
        } catch {
          // 损坏的懒加载地址仍可回退到已填写的 src。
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

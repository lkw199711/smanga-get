import type { subsribeType } from '#type/index.js'

export function positiveMangaId(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value.trim()))) return
  const id = Number(value)
  if (Number.isSafeInteger(id) && id > 0) return id
}

export function isToomicsManga(website: string | undefined): boolean {
  return /^toomics(?:-(?:tc|sc|en))?$/.test(website ?? '')
}

export function toomicsLanguage(url?: string, language?: string, website?: string): string | undefined {
  if (language === 'tc' || language === 'sc' || language === 'en') return language
  const fromUrl = typeof url === 'string' ? url.match(/\/(tc|sc|en)\//)?.[1] : undefined
  return fromUrl ?? (typeof website === 'string' ? website.match(/^toomics-(tc|sc|en)$/)?.[1] : undefined)
}

export function sourceMangaKey(website: string, id: number, language = ''): string {
  return JSON.stringify([website, language, id])
}

export function subscriptionKey(item: Partial<subsribeType>): string {
  const id = positiveMangaId(item.id)
  if (isToomicsManga(item.website) && id) {
    return sourceMangaKey('toomics', id, toomicsLanguage(item.url, item.langTag, item.website) ?? 'tc')
  }
  if (item.website === 'omegascans' && id) return sourceMangaKey(item.website, id)
  if (item.website === 'gentleman') {
    const url = typeof item.url === 'string' ? item.url.trim().split('#', 1)[0] : undefined
    return JSON.stringify([item.website, url ? 'url' : 'name', url || item.name])
  }
  return JSON.stringify([item.website, id ?? (String(item.id ?? '').trim() || item.name)])
}

export function normalizeSubscriptionTask<T extends subsribeType>(item: T): T {
  if (!isToomicsManga(item.website)) return item
  return { ...item, website: 'toomics', langTag: toomicsLanguage(item.url, item.langTag, item.website) ?? 'tc' }
}

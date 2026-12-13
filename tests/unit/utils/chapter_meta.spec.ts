import { test } from '@japa/runner'
import { preserveChapterImageCounts } from '#utils/chapter-meta'

test('refreshing a chapter list keeps verified counts without backfilling legacy chapters', ({
  assert,
}) => {
  const legacy = { name: 'Legacy', url: '/legacy', imageNum: 40 }
  const downloaded = { name: 'Downloaded', url: '/downloaded', imageCount: 15 }
  const offline = { name: 'Removed from the site', url: '/removed', imageCount: 25 }
  const newChapter = { name: 'Pending', url: '/pending' }
  const refreshed = preserveChapterImageCounts(
    [{ name: 'New title', url: downloaded.url }, legacy, newChapter],
    [legacy, downloaded, offline],
    'url'
  )

  assert.deepEqual(refreshed, [
    { name: 'New title', url: downloaded.url, imageCount: 15 },
    legacy,
    newChapter,
    offline,
  ])
})

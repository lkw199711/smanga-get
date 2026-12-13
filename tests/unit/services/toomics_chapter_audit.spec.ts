import { test } from '@japa/runner'
import { checkNumberedPageFiles } from '#services/chapter-page-audit'
import { hasCompleteToomicsImageList } from '#services/toomics/viewer'

test('a contiguous local prefix only proves completeness when the expected page count is known', ({
  assert,
}) => {
  const pages = [
    { name: '00000.jpg', size: 300 },
    { name: 'nested/00001.jpg', size: 300 },
  ]
  const offline = checkNumberedPageFiles(pages, null)
  assert.equal(offline.status, 'unverified')
  assert.deepEqual(offline.missingPages, [])

  const shortened = checkNumberedPageFiles(pages, 4)
  assert.equal(shortened.status, 'issue')
  assert.deepEqual(shortened.missingPages, [[3, 4]])
  assert.equal(checkNumberedPageFiles(pages, 2).status, 'verified')
})

test('finds local gaps and rejects an ambiguous viewer page list', ({ assert }) => {
  const offline = checkNumberedPageFiles(
    [
      { name: '00000.jpg', size: 300 },
      { name: '00002.jpg', size: 0 },
      { name: '00002.png', size: 300 },
      { name: 'cover.jpg', size: 300 },
    ],
    null
  )
  assert.equal(offline.status, 'issue')
  assert.deepEqual(offline.missingPages, [[2, 2]])
  assert.deepEqual(offline.smallPages, [3])
  assert.deepEqual(offline.duplicatePages, [3])

  const first = { index: 0, url: '', isLast: false }
  const last = { index: 1, url: '', isLast: true }
  assert.isFalse(hasCompleteToomicsImageList([first]))
  assert.isFalse(hasCompleteToomicsImageList([first, { ...last, index: 2 }]))
  assert.isTrue(hasCompleteToomicsImageList([first, last]))
})

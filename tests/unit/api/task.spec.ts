import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { mock } from 'node:test'
import { test } from '@japa/runner'
import { MangaTask, task_read, task_remove, task_write } from '#api/task'
import { omegascansBrowser, recordTaskCookieSave } from '#api/browser'
import type { taskType } from '#type/index.js'
import { get_config, get_config_path, replace_config, save_config, set_config, startConfigCache, TaskAbortError, TaskPauseError } from '#utils/index'
import { getTestDataFile, resetTestDataDir } from '#tests/helpers/test_data_dir'

function makeTask(params: Partial<taskType> = {}): taskType {
  return {
    website: params.website ?? 'unit-test',
    id: params.id ?? 1,
    name: params.name ?? '测试任务',
    url: params.url,
    taskId: params.taskId,
  }
}

function stopAfterCurrentTask(taskQueue: MangaTask) {
  taskQueue.scheduler = {
    async beforeTask() {},
    async afterTask() {},
    shouldContinue() {
      return false
    },
  }
}

function usePassThroughScheduler(taskQueue: MangaTask) {
  taskQueue.scheduler = {
    async beforeTask() {},
    async afterTask() {},
    shouldContinue() {
      return true
    },
  }
}

function nextTurn() {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

test.group('task queue', (group) => {
  group.each.setup(() => {
    resetTestDataDir()
    fs.rmSync(getTestDataFile('task.json'), { force: true })
  })

  test('历史任务文件不存在时返回空数组', ({ assert }) => {
    assert.deepEqual(task_read(), [])
  })

  test('读取历史任务文件时会补 taskId 且不覆盖原始 id', ({ assert }) => {
    task_write([makeTask({ website: 'omegascans-update', id: 0, name: '扫描任务' })])

    const tasks = task_read()

    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].id, 0)
    assert.notEqual(tasks[0].taskId, undefined)
  })

  test('旧任务文件 API 可按 taskId 删除', ({ assert }) => {
    task_write([
      makeTask({ taskId: 'task-a', id: 1, name: 'A' }),
      makeTask({ taskId: 'task-b', id: 2, name: 'B' }),
    ])

    task_remove({ website: 'unit-test', id: 1, taskId: 'task-a' })

    const tasks = task_read()

    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].taskId, 'task-b')
  })

  test('内存队列删除任务时不依赖被改写后的 id', ({ assert }) => {
    const taskQueue = new MangaTask([
      makeTask({ website: 'gentleman', id: 1, name: 'A' }),
      makeTask({ website: 'gentleman', id: 2, name: 'B' }),
    ])

    taskQueue.remove({ website: 'gentleman', id: 1, name: 'A' })

    assert.deepEqual(
      taskQueue.get().map((task) => task.name),
      ['B']
    )
  })

  test('任务成功后保留成功运行态', async ({ assert }) => {
    const taskQueue = new MangaTask([makeTask()], () => ({
      async start() {},
    }))
    stopAfterCurrentTask(taskQueue)

    await taskQueue.run()

    assert.equal(taskQueue.running, false)
    assert.equal(taskQueue.getRunning()?.status, 'success')
    assert.equal(taskQueue.get().length, 0)
  })

  test('TaskPauseError 会暂停当前任务且不会继续调度', async ({ assert }) => {
    const taskQueue = new MangaTask([makeTask()], () => ({
      async start() {
        throw new TaskPauseError('需要人工验证')
      },
    }))

    await taskQueue.run()

    assert.equal(taskQueue.running, false)
    assert.equal(taskQueue.getRunning()?.status, 'paused')
    assert.equal(taskQueue.getRunning()?.error, '需要人工验证')
    assert.equal(taskQueue.get().length, 0)
  })

  test('可恢复暂停会保留当前任务，人工处理后从队首继续', async ({ assert }) => {
    let startCount = 0
    const taskQueue = new MangaTask([makeTask({ website: 'gentleman' })], () => ({
      async start() {
        startCount++
        if (startCount === 1) {
          throw new TaskPauseError('需要登录', { resumeTask: true })
        }
      },
    }))
    stopAfterCurrentTask(taskQueue)

    await taskQueue.run()

    assert.equal(taskQueue.getRunning()?.status, 'paused')
    assert.equal(taskQueue.get().length, 1)
    assert.isTrue(taskQueue.resume())

    for (let i = 0; i < 20 && taskQueue.running; i++) {
      await new Promise((resolve) => setImmediate(resolve))
    }

    assert.equal(startCount, 2)
    assert.equal(taskQueue.get().length, 0)
    assert.equal(taskQueue.getRunning()?.status, 'success')
  })

  test('TaskAbortError 会标记当前任务失败并停止，但不清空队列', async ({ assert }) => {
    const taskQueue = new MangaTask(
      [makeTask({ id: 1, name: 'A' }), makeTask({ id: 2, name: 'B' })],
      () => ({
        async start() {
          throw new TaskAbortError('连续空章节')
        },
      })
    )

    await taskQueue.run()

    assert.equal(taskQueue.running, false)
    assert.equal(taskQueue.get().length, 1) // 任务 B 仍在队列
    assert.equal(taskQueue.getRunning()?.status, 'failed')
    assert.equal(taskQueue.getRunning()?.error, '连续空章节')
  })

  test('普通失败会按单个任务重试，超过上限后跳过', async ({ assert }) => {
    let startCount = 0
    const taskQueue = new MangaTask([makeTask()], () => ({
      async start() {
        startCount++
        throw new Error('下载失败')
      },
    }))
    usePassThroughScheduler(taskQueue)

    await taskQueue.run()

    assert.equal(startCount, 11)
    assert.equal(taskQueue.running, false)
    assert.equal(taskQueue.get().length, 0)
  })

  test('浏览器收尾期间新增的任务会由当前队列继续执行', async ({ assert }) => {
    const started: Array<number | string> = []
    const firstTask = makeTask({ id: 1, name: 'A' })
    const secondTask = makeTask({ id: 2, name: 'B' })
    const taskQueue = new MangaTask([firstTask], (task) => ({
      async start() {
        started.push(task.id)
      },
    }))
    usePassThroughScheduler(taskQueue)

    omegascansBrowser.browser = {
      connected: true,
      async close() {
        taskQueue.add(secondTask)
      },
    } as any

    await taskQueue.run()

    assert.deepEqual(started, [1, 2])
    assert.isNull(omegascansBrowser.browser)
    assert.equal(taskQueue.get().length, 0)
  })

  test('并行最多占用三个名额，同站点串行，关闭并行时等待现有任务收尾', async ({ assert }) => {
    const started: string[] = []
    const toomics = Promise.withResolvers<void>()
    const omegascans = Promise.withResolvers<void>()
    const gentleman = Promise.withResolvers<void>()
    const gates = new Map([
      ['下载', toomics],
      ['OmegaScans', omegascans],
      ['Gentleman', gentleman],
    ])
    const queue = new MangaTask([
      makeTask({ website: 'toomics', name: '下载' }),
      makeTask({ website: 'toomics-update-sc', id: 0, name: '扫描' }),
      makeTask({ website: 'omegascans', name: 'OmegaScans' }),
      makeTask({ website: 'gentleman', name: 'Gentleman' }),
      makeTask({ website: 'bilibili', name: 'Bilibili' }),
    ], (task) => ({
      async start() {
        started.push(task.name)
        await gates.get(task.name)?.promise
      },
    }))
    usePassThroughScheduler(queue)

    const finished = queue.run()
    await nextTurn()
    assert.equal(queue.mode, 'serial')
    assert.deepEqual(started, ['下载'])

    queue.setParallel(true)
    await nextTurn()
    assert.deepEqual(started, ['下载', 'OmegaScans', 'Gentleman'])
    assert.equal(queue.snapshot().occupied, 3)
    assert.isFalse(queue.beginManualAuth('bilibili'))
    assert.equal(queue.snapshot().queues.find(({ key }) => key === 'toomics')?.waiting[0].name, '扫描')

    queue.setParallel(false)
    omegascans.resolve()
    gentleman.resolve()
    await nextTurn()
    assert.equal(queue.mode, 'draining')
    assert.deepEqual(started, ['下载', 'OmegaScans', 'Gentleman'])

    toomics.resolve()
    await finished
    assert.equal(queue.mode, 'serial')
    assert.deepEqual(started, ['下载', 'OmegaScans', 'Gentleman', '扫描', 'Bilibili'])
  })

  test('站点排序和清空仅影响本站等待任务，认证期间其他站点继续执行', async ({ assert }) => {
    const busy = Promise.withResolvers<void>()
    const started: string[] = []
    const queue = new MangaTask([
      makeTask({ website: 'gentleman', name: '待认证' }),
      makeTask({ website: 'toomics', name: '下载中' }),
      makeTask({ website: 'toomics-update-tc', name: '扫描' }),
      makeTask({ website: 'gentleman', name: '等待甲' }),
      makeTask({ website: 'gentleman', name: '等待乙' }),
    ], (task) => ({
      async start() {
        started.push(task.name)
        if (task.name === '下载中') await busy.promise
        if (task.name === '待认证' && started.filter((name) => name === task.name).length === 1) {
          throw new TaskPauseError('请登录', { resumeTask: true })
        }
      },
    }))
    usePassThroughScheduler(queue)
    queue.setParallel(true)
    await nextTurn()

    assert.equal(queue.getRunning('gentleman')?.status, 'paused')
    assert.equal(queue.getRunning('toomics')?.status, 'running')
    const gentleman = queue.snapshot().queues.find(({ key }) => key === 'gentleman')!
    assert.deepEqual(gentleman.waiting.map(({ name }) => name), ['等待甲', '等待乙'])
    queue.reorder([...gentleman.waiting].reverse(), 'gentleman')
    assert.deepEqual(queue.get().map(({ name }) => name), ['待认证', '扫描', '等待乙', '等待甲'])
    queue.clear('gentleman')
    assert.deepEqual(queue.get().map(({ name }) => name), ['待认证', '扫描'])

    assert.isTrue(queue.beginManualAuth('gentleman'))
    assert.isFalse(queue.beginManualAuth('toomics'))
    busy.resolve()
    await queue.run()
    assert.deepEqual(started, ['待认证', '下载中', '扫描'])

    assert.isTrue(queue.endManualAuth('gentleman', true))
    await queue.run()
    assert.deepEqual(started, ['待认证', '下载中', '扫描', '待认证'])
  })

  for (const action of ['exit', 'shutdown'] as const) {
    test(`${action} 等待人工认证和所有站点收尾，且只执行一次`, async ({ assert }) => {
      const originalConfig = get_config()
      set_config({ endAfterSetCookie: true, shutdownAfterSetCookie: action === 'shutdown' })
      const stopConfigCache = await startConfigCache()
      const started: string[] = []
      const actions: string[] = []
      const close = Promise.withResolvers<void>()
      const queue = new MangaTask([
        makeTask({ website: 'gentleman', name: '待认证' }),
        makeTask({ website: 'omegascans', name: '保存 Cookie' }),
      ], (task) => ({
        async start() {
          started.push(task.name)
          if (task.name === '待认证' && started.filter((name) => name === task.name).length === 1) {
            throw new TaskPauseError('请登录', { resumeTask: true })
          }
          if (task.name === '保存 Cookie') recordTaskCookieSave()
        },
      }), (requestedAction) => { actions.push(requestedAction) })
      usePassThroughScheduler(queue)
      omegascansBrowser.browser = {
        connected: true,
        async close() { await close.promise },
      } as any

      try {
        queue.setParallel(true)
        await nextTurn()
        const readFileSync = fs.readFileSync
        const reads = mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
          assert.notEqual(args[0], get_config_path())
          return readFileSync(...args)
        })
        syncBuiltinESMExports()
        try {
          assert.equal(queue.snapshot().completionAction, action)
          await save_config({ endAfterSetCookie: false, shutdownAfterSetCookie: false })
          assert.isNull(queue.snapshot().completionAction)
          await save_config({ endAfterSetCookie: true, shutdownAfterSetCookie: action === 'shutdown' })
        } finally {
          reads.mock.restore()
          syncBuiltinESMExports()
        }
        assert.isTrue(queue.beginManualAuth('gentleman'))
        assert.isTrue(queue.endManualAuth('gentleman', true))
        await nextTurn()
        assert.deepEqual(actions, [])
        close.resolve()
        await queue.run()
        await queue.run()
        assert.deepEqual(actions, [action])
        assert.deepEqual(started, ['待认证', '保存 Cookie', '待认证'])
      } finally {
        close.resolve()
        await queue.run()
        stopConfigCache()
        replace_config(originalConfig ?? {})
      }
    })
  }
})

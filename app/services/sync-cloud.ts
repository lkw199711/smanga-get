import fs from 'fs'
import path from 'path'
import { pathExists } from '#utils/async-file'
import { copyFolder, get_config, update_sync_cloud_time } from '#utils/index'

class SyncCloud {
  mangaFloder: string = ''
  outFloder: string = ''
  outPutMetaFloderType: string = ''
  deleteSource: boolean = false
  latestSyncCloud: number = 0
  website: string = ''
  private onProgress?: { setTotal: (n: number) => void; report: (msg: string) => void; message: (msg: string) => void }
  constructor(website = '', outPutMetaFloderType = '.', deleteSource = false, onProgress?: any) {
    const config = get_config(website)
    if (!config) {
      console.log('未配置网站', website)
      return
    }
    this.mangaFloder = config.compressPath
    this.outFloder = config.cloudPath
    this.outPutMetaFloderType = outPutMetaFloderType
    this.deleteSource = deleteSource
    this.latestSyncCloud = config.latestSyncCloud
    this.website = website
    if (onProgress) this.onProgress = onProgress
    console.log(this.mangaFloder, this.outFloder, '最新同步时间', this.latestSyncCloud)
  }

  async start() {
    const items = await fs.promises.readdir(this.mangaFloder)
    // 过滤出需要处理的项
    const validItems = items.filter((item) => !/zip/.test(item) && !/smanga-info/.test(item))
    this.onProgress?.setTotal(validItems.length)

    for (let i = 0; i < items.length; i++) {
      const fileName = items[i]
      const filePath = path.join(this.mangaFloder, fileName)
      const outMangaPath = path.join(this.outFloder, fileName)

      if (/zip/.test(fileName)) {
        console.log('跳过压缩包', fileName)
        continue
      } else if (/smanga-info/.test(fileName)) {
      } else {
        this.onProgress?.message(`正在同步: ${fileName}`)
        if (!(await pathExists(outMangaPath))) {
          await fs.promises.mkdir(outMangaPath, { recursive: true })
        }

        // 复制元数据文件夹
        let oldMetaFolder = `${filePath}-smanga-info`
        if (await pathExists(`${filePath}\\.smanga`)) {
          oldMetaFolder = `${filePath}\\.smanga`
        }

        let newMetaFolder = `${this.outFloder}\\${fileName}-smanga-info`
        if (this.outPutMetaFloderType === '.') {
          newMetaFolder = `${this.outFloder}\\${fileName}\\.smanga`
        }

        if (await pathExists(oldMetaFolder)) {
          // skip if meta folder is not modified
          const stat = await fs.promises.stat(oldMetaFolder)
          if (stat.mtimeMs <= this.latestSyncCloud) continue

          await copyFolder(oldMetaFolder, newMetaFolder)
        }

        // 漫画文件夹为空 跳过
        if ((await fs.promises.readdir(filePath)).length === 0) {
          console.log('漫画文件夹为空', fileName)
          continue
        }

        // 压缩漫画文件夹
        await this.zipAndRemoveFolders(
          filePath,
          `${this.outFloder}\\${fileName}`,
          this.latestSyncCloud
        )

        // 更新最新同步时间
        await update_sync_cloud_time(this.website)

        console.log('压缩完成', fileName)
        this.onProgress?.report(`${fileName} 同步完成`)
      }
    }
    console.log('全部处理完成')
  }

  async zipAndRemoveFolders(sourceDir: string, outputPath: string, latestSyncCloud: number) {
    try {
      // 读取目录内容
      const items = await fs.promises.readdir(sourceDir, { withFileTypes: true })

      // 处理每个子文件夹
      for (const item of items) {
        // 不复制文件夹
        if (item.isDirectory()) continue

        const sourceFile = path.join(sourceDir, item.name)
        const outputFile = path.join(outputPath, item.name)

        if (sourceFile === outputFile) continue

        // skip if file is not modified
        const stat = await fs.promises.stat(sourceFile)
        if (stat.mtimeMs <= latestSyncCloud) continue

        await fs.promises.copyFile(sourceFile, outputFile)

        console.log('复制完成', item.name)
      }
    } catch (err) {
      console.error('处理过程中出错:', err)
    }
  }
}

/*
// 使用示例 - 替换为你的目标目录路径
const targetDirectory = './test'; // 修改为你的目录路径
zipAndRemoveFolders(targetDirectory);
*/

export default SyncCloud

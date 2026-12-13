import fs from 'node:fs'
import { pipeline } from 'node:stream/promises'
import archiver, { type Archiver } from 'archiver'

async function writeZip(outputPath: string, addEntries: (archive: Archiver) => void) {
  const archive = archiver('zip', { zlib: { level: 9 } })
  const output = pipeline(archive, fs.createWriteStream(outputPath))
  try {
    addEntries(archive)
    await Promise.all([output, archive.finalize()])
  } catch (error) {
    archive.destroy()
    await output.catch(() => {})
    throw error
  }
  console.log(`${outputPath} 已创建 (${archive.pointer()} bytes)`)
  return true
}

export function zip_directory(sourceDir: string, outputPath: string) {
  return writeZip(outputPath, (archive) => archive.directory(sourceDir, false))
}

export function zipFiles(files: ReadonlyMap<string, string>, outputPath: string) {
  return writeZip(outputPath, (archive) => {
    for (const [name, file] of files) archive.file(file, { name })
  })
}

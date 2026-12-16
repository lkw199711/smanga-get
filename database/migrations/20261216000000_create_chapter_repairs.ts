import { BaseSchema } from '@adonisjs/lucid/schema'
import { chapterRepairSchema } from '#services/chapter-repair-store'

export default class extends BaseSchema {
  async up() {
    for (const statement of chapterRepairSchema) this.schema.raw(statement)
  }

  async down() {
    this.schema.dropTableIfExists('chapter_repair_imports')
    this.schema.dropTableIfExists('chapter_repairs')
  }
}

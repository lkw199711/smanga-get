import { BaseSchema } from '@adonisjs/lucid/schema'
import { subscriptionSchema } from '#services/subscription-schema'

export default class extends BaseSchema {
  async up() {
    for (const statement of subscriptionSchema) this.schema.raw(statement)
  }

  async down() {
    this.schema.dropTableIfExists('subscription_data_imports')
    this.schema.dropTableIfExists('subscriptions')
    this.schema.dropTableIfExists('source_manga_catalog')
  }
}

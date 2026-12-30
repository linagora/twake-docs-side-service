import { describe, expect, it } from 'vitest'
import { bindings, PLATFORM } from './topology.ts'

describe('the queue of the service', () => {
  it('is bound to the member changes of the directory', () => {
    expect(bindings).toContainEqual({ exchange: 'b2b', routingKey: PLATFORM.memberUpdated })
  })
})

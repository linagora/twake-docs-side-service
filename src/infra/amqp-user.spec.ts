import { describe, expect, it } from 'vitest'
import { connectionUser } from './amqp-user.ts'

describe('the user of the connection', () => {
  it('is the user of the URL, decoded', () => {
    expect(connectionUser('amqp://docs-side-service:secret@rabbit:5672/')).toBe('docs-side-service')
    expect(connectionUser('amqps://docs%40side:p%2Fw@rabbit/vhost')).toBe('docs@side')
  })

  it('is guest when the URL names nobody', () => {
    expect(connectionUser('amqp://rabbit')).toBe('guest')
  })
})

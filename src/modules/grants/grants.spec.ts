import { describe, expect, it } from 'vitest'
import { docsMembersOf } from './grants.ts'

const entry = (read_only: boolean, status = 'ready') => ({ member: 'https://bob.example.net', email: 'Bob@example.net', read_only, status })
const bob = (read_only: boolean) => [{ email: 'bob@example.net', workplace_fqdn: 'bob.example.net', read_only }]

describe('the members of a drive', () => {
  it.each([
    ['write then read', [entry(false), entry(true)]],
    ['read then write', [entry(true), entry(false)]]
  ])('two entries of one e-mail keep the write: %s', (_, entries) => {
    expect(docsMembersOf(entries)).toEqual(bob(false))
  })

  it.each([
    ['ready then pending', [entry(true), entry(false, 'pending')]],
    ['pending then ready', [entry(false, 'pending'), entry(true)]]
  ])('an entry not ready gives no right: %s', (_, entries) => {
    expect(docsMembersOf(entries)).toEqual(bob(true))
  })

  it.each([
    ['write then read', [false, true]],
    ['read then write', [true, false]]
  ])('two entries of one instance without an e-mail, one with capitals, keep the write: %s', (_, rights) => {
    const entries = [
      { member: 'https://bob.example.net', read_only: rights[0], status: 'ready' },
      { member: 'https://Bob.Example.net/', read_only: rights[1], status: 'ready' }
    ]
    expect(docsMembersOf(entries)).toEqual([{ workplace_fqdn: 'bob.example.net', read_only: false }])
  })
})

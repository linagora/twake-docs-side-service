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
})

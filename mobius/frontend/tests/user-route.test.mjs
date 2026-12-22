import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canonicalOwnUserPath, matchesUserRoute } from '../src/services/user-route'

const account = { id: 'a42ffbc4-eeeb-4caa-871c-df5f571d3a83', username: 'example_user' }

test('current username and legacy account ID both match a personal homepage', () => {
  assert.equal(matchesUserRoute(account.username, account), true)
  assert.equal(matchesUserRoute('Example_User', account), true)
  assert.equal(matchesUserRoute(account.id, account), true)
})

test('other users, partial usernames and missing accounts do not match', () => {
  assert.equal(matchesUserRoute('another_user', account), false)
  assert.equal(matchesUserRoute('example', account), false)
  assert.equal(matchesUserRoute('', account), false)
  assert.equal(matchesUserRoute(account.id, null), false)
})

test('replaces only the account segment and leaves other accounts untouched', () => {
  assert.equal(canonicalOwnUserPath(`/u/${account.id}/p/project/i/issue`, account), '/u/example_user/p/project/i/issue')
  assert.equal(canonicalOwnUserPath('/u/Example_User/p/project/r/research', account), '/u/example_user/p/project/r/research')
  assert.equal(canonicalOwnUserPath('/u/example_user', account), null)
  assert.equal(canonicalOwnUserPath('/u/another_user/p/project', account), null)
})

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { startExternalLogin } from '../src/external-login.js'

const code = 'A'.repeat(43)
let received: string | undefined
const flow = await startExternalLogin('https://mobius.example', false, value => { received = value }, () => assert.fail('unexpected timeout'))
try {
  const url = new URL(flow.url)
  assert.equal(url.origin, 'https://mobius.example')
  assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update(flow.verifier).digest('base64url'))
  const callback = new URL(url.searchParams.get('redirect_uri')!)
  assert.equal(callback.hostname, '127.0.0.1')
  callback.search = new URLSearchParams({ code, state: 'wrong-state' }).toString()
  assert.equal((await fetch(callback)).status, 400)
  assert.equal(received, undefined)
  callback.searchParams.set('state', flow.state)
  assert.equal((await fetch(callback)).status, 200)
  assert.equal(received, code)
} finally { flow.close() }

const manual = await startExternalLogin('https://mobius.example', true, () => assert.fail('unexpected callback'), () => assert.fail('unexpected timeout'))
try {
  const url = new URL(manual.url)
  assert.equal(url.searchParams.get('mode'), 'manual')
  assert.equal(url.searchParams.has('redirect_uri'), false)
} finally { manual.close() }

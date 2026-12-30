'use strict'

const loopbackOnly = require('./loopback-only') // first: no test may connect beyond this machine
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const http = require('node:http')
const net = require('node:net')
const vm = require('node:vm')
const { Vexo } = require('..')
const { version } = require('../package.json')

// A local API that records each batch request and answers with the next scripted response.
async function fakeApi (responses = []) {
  const requests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      // Answer a GET as if it delivered the batch, as a server that a redirect points at might.
      if (req.method === 'GET') {
        requests.push({ method: req.method, url: req.url })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ success: true, code: 200, data: { accepted: 1, dropped: [] } }))
      }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(body) })
      const next = responses.shift() || { status: 200 }
      const accepted = requests.at(-1).body.batch.length
      if (next.breakOff || next.stall) {
        // The status line and part of the body; then the connection closes, or stays open with nothing more.
        res.writeHead(next.status, { 'Content-Type': 'application/json', 'Content-Length': '100', ...next.headers })
        res.write('{"success":')
        if (next.breakOff) {
          // After a pause, so that fetch() has resolved with the headers before the body breaks off.
          setTimeout(() => res.socket.destroy(), 100)
        }
        return
      }
      res.writeHead(next.status, { 'Content-Type': 'application/json', ...next.headers })
      res.end(next.raw ?? JSON.stringify(next.body || { success: true, code: 200, data: { accepted, dropped: [] } }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const host = `http://127.0.0.1:${server.address().port}`
  const close = () => new Promise((resolve) => {
    server.close(resolve)
    server.closeAllConnections()
  })
  return { host, requests, close }
}

function client (host, options = {}) {
  const errors = []
  const vexo = new Vexo('test-key', { host, flushInterval: 60000, onError: (e) => errors.push(e), ...options })
  return { vexo, errors }
}

test('sends queued messages as one batch with the API key', async (t) => {
  const api = await fakeApi()
  t.after(api.close)
  const { vexo, errors } = client(api.host)

  vexo.identify({ distinctId: 'user_1', traits: { plan: 'pro' } })
  vexo.capture({ distinctId: 'user_1', event: 'purchase', properties: { amount: 42 } })
  await vexo.shutdown()

  assert.equal(api.requests.length, 1)
  const [request] = api.requests
  assert.equal(request.method, 'POST')
  assert.equal(request.url, '/v1/batch')
  assert.equal(request.headers['x-api-key'], 'test-key')
  assert.equal(request.headers['user-agent'], `vexo-node/${version}`)
  const [identify, capture] = request.body.batch
  assert.deepEqual({ type: identify.type, distinctId: identify.distinctId, traits: identify.traits },
    { type: 'identify', distinctId: 'user_1', traits: { plan: 'pro' } })
  assert.equal(capture.type, 'capture')
  assert.equal(capture.event, 'purchase')
  assert.deepEqual(capture.properties, { amount: 42 })
  assert.ok(Number.isInteger(capture.timestamp) && Math.abs(capture.timestamp - Date.now()) < 5000)
  assert.notEqual(identify.messageId, capture.messageId)
  assert.deepEqual(errors, [])
})

test('sends timestamps as integer epoch ms and a caller\'s messageId unchanged', async (t) => {
  const api = await fakeApi()
  t.after(api.close)
  const { vexo } = client(api.host)

  vexo.capture({ distinctId: 'u', event: 'a', timestamp: new Date('2026-11-07T12:00:00Z'), messageId: 'order-1' })
  vexo.capture({ distinctId: 'u', event: 'b', timestamp: 1794052800000.9 })
  vexo.capture({ distinctId: 'u', event: 'c', timestamp: '2026-11-07T12:00:00+02:00' })
  await vexo.shutdown()

  const [date, number, iso] = api.requests[0].body.batch
  assert.deepEqual([date.timestamp, number.timestamp, iso.timestamp], [1794052800000, 1794052800000, '2026-11-07T12:00:00+02:00'])
  assert.equal(date.messageId, 'order-1')
  assert.match(number.messageId, /^[0-9a-f-]{36}$/)
})

test('reports a 2xx whose body is not the API\'s, once, without changing the circuit', async (t) => {
  // A proxy's or a web server's page may have passed the batch on: it's reported, not retried, and the circuit is left
  // as it is (SPEC C27). The API's every answer is a JSON object with a success key.
  const message = 'vexo: batch sent, but the HTTP 200 response isn\'t the Vexo API\'s; check the host setting'
  for (const raw of ['<html>ok</html>', '[]', 'null', '"OK"', '{"data":{}}', Buffer.from([0xff])]) {
    const retry = { status: 500, headers: { 'Retry-After': '0' } }
    const page = { status: 200, raw }
    const api = await fakeApi([page, retry, retry, page, retry, { status: 204, raw: '' }, retry, retry])
    const { vexo, errors } = client(api.host, { maxRetries: 1 })
    for (const event of ['page', 'next', 'again', 'last', 'empty', 'after']) {
      vexo.capture({ distinctId: 'u', event })
      await vexo.flush()
    }
    await vexo.shutdown()
    await api.close()

    // The page isn't retried. It doesn't open the circuit: "next" still gets its retry, and uses it up. Nor does it
    // close the circuit "next" opened: "last" gets a single attempt. A 204 counts as delivered and closes the
    // circuit: "after" gets its retry again.
    assert.deepEqual(api.requests.map((request) => request.body.batch[0].event),
      ['page', 'next', 'next', 'again', 'last', 'empty', 'after', 'after'], String(raw))
    assert.deepEqual(errors.map((error) => error.status), [200, 500, 200, 500, 500], String(raw))
    assert.deepEqual([errors[0].message, errors[2].message, errors[0].batch.length], [message, message, 1])
  }
})

test('counts an envelope whose data is not an object as delivered', async (t) => {
  // SPEC W6: nothing dropped or failed.
  const api = await fakeApi([{ status: 200, raw: '{"success":true,"data":"OK"}' }])
  t.after(api.close)
  const { vexo, errors } = client(api.host)

  vexo.capture({ distinctId: 'u', event: 'a' })
  await vexo.shutdown()
  assert.equal(api.requests.length, 1)
  assert.deepEqual(errors, [])
})

test('sends a batch again when a 2xx body breaks off', async (t) => {
  const api = await fakeApi([{ status: 200, breakOff: true }])
  t.after(api.close)
  const { vexo, errors } = client(api.host)

  vexo.capture({ distinctId: 'u', event: 'a' })
  await vexo.shutdown()

  assert.equal(api.requests.length, 2)
  assert.equal(api.requests[1].body.batch[0].messageId, api.requests[0].body.batch[0].messageId)
  assert.deepEqual(errors, [])
})

test('reports a 4xx whose body breaks off with its status, once', async (t) => {
  const api = await fakeApi([{ status: 400, breakOff: true }])
  t.after(api.close)
  const { vexo, errors } = client(api.host)

  vexo.capture({ distinctId: 'u', event: 'a' })
  await vexo.shutdown()

  assert.equal(api.requests.length, 1)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].status, 400)
  assert.equal(errors[0].batch.length, 1)
  assert.equal(errors[0].message, 'vexo: batch rejected with HTTP 400: ')
})

test('times out a response body that stalls and sends the batch again', { timeout: 10000 }, async (t) => {
  const api = await fakeApi([{ status: 200, stall: true }])
  t.after(api.close)
  const { vexo, errors } = client(api.host, { timeout: 300 })

  vexo.capture({ distinctId: 'u', event: 'a' })
  await vexo.shutdown()

  // At least 2: on a slow runner the retry can time out too.
  assert.ok(api.requests.length >= 2)
  assert.equal(api.requests.at(-1).body.batch[0].messageId, api.requests[0].body.batch[0].messageId)
  assert.deepEqual(errors, [])
})

test('reports a 5xx whose body times out with its status', { timeout: 10000 }, async (t) => {
  const api = await fakeApi([{ status: 503, stall: true, headers: { 'Retry-After': '0' } }])
  t.after(api.close)
  // A timeout well above the time the headers take on a loaded machine.
  const { vexo, errors } = client(api.host, { timeout: 1000, maxRetries: 0 })

  vexo.capture({ distinctId: 'u', event: 'a' })
  await vexo.shutdown()

  assert.equal(api.requests.length, 1)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].status, 503)
  assert.equal(errors[0].message, 'vexo: batch rejected with HTTP 503: ')
})

test('reports what the last attempt failed with when the shutdown deadline ends the wait for the next', async (t) => {
  const failed = { success: true, code: 200, data: { accepted: 0, dropped: [], failed: [{ index: 0, reason: 'retry' }] } }
  const cases = [
    // The deadline comes before the backoff (at least 500 ms) or the Retry-After ends.
    { responses: [{ status: 200, breakOff: true }], message: /^vexo: batch sent, but its HTTP 200 response couldn't be read: / },
    { responses: [{ status: 503, headers: { 'Retry-After': '5' } }], message: /^vexo: batch rejected with HTTP 503/, status: 503 },
    // The 500 was answered by a 200 that listed the message as failed: that resend is what the deadline ends.
    {
      responses: [{ status: 500, headers: { 'Retry-After': '0' } }, { status: 200, headers: {}, body: failed }],
      message: /^vexo: shutdown deadline reached before the batch was sent$/
    }
  ]
  for (const { responses, message, status } of cases) {
    const requests = responses.length
    const api = await fakeApi(responses)
    t.after(api.close)
    const { vexo, errors } = client(api.host, { shutdownTimeout: 400 })

    vexo.capture({ distinctId: 'u', event: 'a' })
    await vexo.shutdown()

    assert.equal(api.requests.length, requests)
    assert.equal(errors.length, 1)
    assert.match(errors[0].message, message)
    assert.equal(errors[0].status, status)
    assert.equal(errors[0].batch.length, 1)
  }
})

test('does not follow a redirect, and reports it once without changing the circuit', async (t) => {
  const message = (status) => `vexo: batch rejected with HTTP ${status}: the SDK doesn't follow redirects; check the host setting`
  const at = { Location: '/v1/batch' }
  for (const [response, location] of [
    [{ status: 301, headers: at }, ' (Location: /v1/batch)'],
    [{ status: 308, headers: at }, ' (Location: /v1/batch)'],
    [{ status: 302 }, ''],
    [{ status: 301, headers: { Location: 'http://[::1' } }, ' (Location: http://[::1)'],
    [{ status: 307, headers: at, breakOff: true }, ' (Location: /v1/batch)']
  ]) {
    const retry = { status: 500, headers: { 'Retry-After': '0' } }
    const api = await fakeApi([response, retry, retry, response, retry])
    t.after(api.close)
    const { vexo, errors } = client(api.host, { maxRetries: 1 })

    for (const event of ['moved', 'next', 'again', 'last']) {
      vexo.capture({ distinctId: 'u', event })
      await vexo.flush()
    }

    // Each redirect is reported, not followed or retried. It doesn't open the circuit: "next" still gets its retry,
    // and uses it up. Nor does it close the circuit "next" opened: "last" gets a single attempt.
    assert.deepEqual(api.requests.map((r) => r.body?.batch[0].event ?? r.method), ['moved', 'next', 'next', 'again', 'last'])
    assert.deepEqual(errors.map((e) => e.status), [response.status, 500, response.status, 500])
    for (const [error, event] of [[errors[0], 'moved'], [errors[2], 'again']]) {
      assert.equal(error.message, message(response.status) + location)
      assert.deepEqual(error.batch.map((m) => m.event), [event])
    }
  }
})

test('shutdown aborts a response body that stalls at shutdownTimeout', { timeout: 10000 }, async (t) => {
  const api = await fakeApi([{ status: 200, stall: true }])
  t.after(api.close)
  // A deadline well above the time the headers take on a loaded machine.
  const { vexo, errors } = client(api.host, { shutdownTimeout: 1000 })

  vexo.capture({ distinctId: 'u', event: 'a' })
  const started = Date.now()
  await vexo.shutdown()

  assert.ok(Date.now() - started < 3000, `shutdown took ${Date.now() - started} ms`)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].message, 'vexo: batch sent, but its HTTP 200 response couldn\'t be read: vexo: shutdown deadline reached')
})

test('reports each batch at once, without a request, when the host is not an http or https URL', async (t) => {
  // fetch() is stubbed: nothing leaves the process, even where a host is taken for the default one.
  const realFetch = globalThis.fetch
  let requests = 0
  globalThis.fetch = async () => { requests++; throw new TypeError('fetch failed') }
  t.after(() => { globalThis.fetch = realFetch })
  // data: is answered with 200 by fetch() itself, so each batch counted as delivered. A host of only slashes isn't
  // empty, so it isn't the default host either. Nor is one with no string form, which made the constructor throw.
  for (const host of ['api.vexo.co', 'localhost:8080', 'ftp://127.0.0.1:9', 'data:,', 'https://', '/', ' / ',
    'http://127.0.0.1:99999', 'http://user:secret@127.0.0.1:9', 'http://user@127.0.0.1:9', 'http://:secret@127.0.0.1:9',
    Object.create(null), { toString () { throw new Error('no string form') } }]) {
    const errors = []
    const vexo = new Vexo('key', { host, flushInterval: 0, maxRetries: 1, onError: (error) => errors.push(error) })
    for (const event of ['a', 'b']) {
      vexo.capture({ distinctId: 'u', event })
      await vexo.flush()
    }

    // No retry and no circuit: each batch is reported once, with a message that points at the host setting.
    const message = 'vexo: batch not sent: host must be an http or https URL without a user name or password; ' +
      'check the host setting'
    assert.deepEqual(errors.map((error) => [error.message, error.status, error.batch.map((m) => m.event)]),
      [[message, undefined, ['a']], [message, undefined, ['b']]])
    assert.equal(vexo.circuitOpen, false)
    await vexo.shutdown()
  }
  assert.equal(requests, 0)
})

// console.error's argument lists during the test.
function consoleErrors (t) {
  const logged = []
  const consoleError = console.error
  console.error = (...args) => logged.push(args)
  t.after(() => { console.error = consoleError })
  return logged
}

// It doesn't repeat what it was reporting, as a logger that isn't set up wouldn't: the SDK writes that.
function throwingOnError () {
  throw new Error('callback failed')
}

// What the SDK wrote when onError threw: the callback's error, then the report it was handling.
function written (logged) {
  return logged.map(([prefix, thrown, ...rest]) => [prefix, thrown.message, ...rest])
}

function threw (reported) {
  return ['[vexo] onError threw:', 'callback failed', 'while reporting:', reported]
}

test('keeps sending, and capture() still returns, when onError throws', async (t) => {
  const api = await fakeApi([{ status: 400, body: { success: false, message: 'bad batch' } }])
  t.after(api.close)
  const logged = consoleErrors(t)
  const vexo = new Vexo('test-key', { host: api.host, flushInterval: 0, maxQueueSize: 1, onError: throwingOnError })

  vexo.capture({ distinctId: 'u', event: 'a' })
  vexo.capture({ distinctId: 'u', event: 'full' }) // reported from capture() itself: the queue holds one message
  await vexo.flush() // the 400 is reported from the send
  vexo.capture({ distinctId: 'u', event: 'b' })
  await vexo.flush()

  assert.deepEqual(api.requests.map((request) => request.body.batch.map((m) => m.event)), [['a'], ['b']])
  // Each failure is written once: the callback's error, with its stack, and what it was reporting.
  assert.deepEqual(written(logged), [
    threw('vexo: the queue is full; message dropped'),
    threw('vexo: batch rejected with HTTP 400: {"success":false,"message":"bad batch"}')
  ])
  assert.ok(logged.every(([, error]) => error.stack))
})

test('capture() still returns when onError throws and writing that to the console throws too', async (t) => {
  // A thrown value whose inspection throws, say: console.error() throws in its turn, and nothing more can be done.
  t.mock.method(console, 'error', () => { throw new Error('inspect threw') })
  const vexo = new Vexo('test-key', { host: 'http://127.0.0.1:9', maxQueueSize: 0, onError: throwingOnError })

  vexo.capture({ distinctId: 'u', event: 'full' }) // reported from capture() itself

  await vexo.shutdown()
})

test('sends failed messages again, and capture() still returns, when onError throws', async (t) => {
  // Reaching onError directly, a report of dropped messages would end the send before the resend, and a message
  // that's dropped in capture() would make it throw.
  const api = await fakeApi([{
    status: 200,
    body: { success: true, code: 200, data: { accepted: 0, dropped: [{ index: 0, reason: 'too old' }], failed: [{ index: 1, reason: 'retry' }] } }
  }])
  t.after(api.close)
  const logged = consoleErrors(t)
  const vexo = new Vexo('test-key', { host: api.host, flushInterval: 0, onError: throwingOnError })

  vexo.capture({ distinctId: 'u', event: 'dropped' })
  vexo.capture({ distinctId: 'u', event: 'failed' })
  vexo.capture({ event: 'no distinctId' })
  vexo.capture({ distinctId: 'u', event: 'BigInt', properties: { n: 1n } })
  vexo.capture({ distinctId: 'u', event: 'too large', properties: { text: 'x'.repeat(5 * 1024 * 1024) } })
  await vexo.flush()
  await vexo.shutdown()
  vexo.capture({ distinctId: 'u', event: 'after shutdown' })

  assert.deepEqual(api.requests.map((request) => request.body.batch.map((m) => m.event)), [['dropped', 'failed'], ['failed']])
  assert.deepEqual(written(logged), [
    threw('vexo: capture needs a distinctId and an event'),
    threw('vexo: message dropped, it can\'t be sent as JSON: Do not know how to serialize a BigInt'),
    threw('vexo: message dropped, it is larger than 5 MB'),
    threw('vexo: the server dropped 1 message(s): too old'),
    threw('vexo: the client is shut down; message dropped')
  ])
})

test('shutdown() resolves at its deadline when onError throws', { timeout: 10000 }, async (t) => {
  // Reaching onError directly, the report of what's dropped at the deadline would reject shutdown().
  const api = await fakeApi([{ status: 200, stall: true }])
  t.after(api.close)
  const logged = consoleErrors(t)
  // flushAt 1: a is sent, and stalls, while b waits behind it. A deadline well above the time the headers take.
  const vexo = new Vexo('test-key', { host: api.host, flushAt: 1, flushInterval: 0, shutdownTimeout: 1000, onError: throwingOnError })

  vexo.capture({ distinctId: 'u', event: 'a' })
  vexo.capture({ distinctId: 'u', event: 'b' })
  await vexo.shutdown()

  assert.deepEqual(api.requests.map((request) => request.body.batch.map((m) => m.event)), [['a']])
  assert.deepEqual(written(logged), [
    threw('vexo: batch sent, but its HTTP 200 response couldn\'t be read: vexo: shutdown deadline reached'),
    threw('vexo: shutdown deadline reached; 1 message(s) dropped')
  ])
})

test('keeps sending when an async onError rejects', async (t) => {
  // Its rejection, unhandled, would end the process on Node.js 15 and later.
  const api = await fakeApi([{ status: 400, body: { success: false, message: 'bad batch' } }])
  t.after(api.close)
  const logged = consoleErrors(t)
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))
  const vexo = new Vexo('test-key', { host: api.host, flushInterval: 0, onError: async () => throwingOnError() })

  vexo.capture({ distinctId: 'u', event: 'a' })
  await vexo.flush()
  vexo.capture({ distinctId: 'u', event: 'b' })
  await vexo.flush()
  await new Promise((resolve) => setImmediate(resolve)) // unhandledRejection fires after the microtasks run

  assert.deepEqual(api.requests.map((request) => request.body.batch.map((m) => m.event)), [['a'], ['b']])
  assert.deepEqual(unhandled, [])
  assert.deepEqual(written(logged), [threw('vexo: batch rejected with HTTP 400: {"success":false,"message":"bad batch"}')])
})

test('sends to an https host, the default one included', async (t) => {
  // fetch() is stubbed: nothing leaves the process.
  const realFetch = globalThis.fetch
  const urls = []
  globalThis.fetch = async (url) => { urls.push(url); return new Response('{"success":true}', { status: 200 }) }
  t.after(() => { globalThis.fetch = realFetch })
  const errors = []
  // ' \n': a host that's empty once trimmed, as a VEXO_HOST= line in a .env file leaves it, is the default host.
  for (const options of [{}, { host: 'https://example.test/' }, { host: ' \n' }]) {
    const vexo = new Vexo('key', { ...options, flushInterval: 0, onError: (error) => errors.push(error) })
    vexo.capture({ distinctId: 'u', event: 'a' })
    await vexo.shutdown()
  }

  assert.deepEqual(urls, ['https://api.vexo.co/v1/batch', 'https://example.test/v1/batch', 'https://api.vexo.co/v1/batch'])
  assert.deepEqual(errors, [])
})

test('strips whitespace and trailing slashes around the host, in any mix, and does not throw for a host that is not a string', async (t) => {
  // As a .env file can leave it. A space left at the end would otherwise land in the path. A byte order mark, as
  // readFileSync leaves from a file that starts with one, is whitespace the URL parser doesn't strip.
  const api = await fakeApi()
  t.after(api.close)
  // new URL(): a host that isn't a string, which the constructor passes to String().
  for (const host of [` ${api.host}/ \n`, `${api.host} /`, `${api.host}/\r/`, `\uFEFF${api.host}`, new URL(api.host)]) {
    const { vexo, errors } = client(host)
    vexo.capture({ distinctId: 'u', event: 'a' })
    await vexo.shutdown()
    assert.deepEqual(errors, [], String(host))
  }

  assert.deepEqual(api.requests.map((request) => request.url), Array(5).fill('/v1/batch'))
})

test('the loopback-only guard refuses a connection to a Vexo host before it is made', async () => {
  // The canary. The guard refuses the default host, checked directly: no test sends to it, so a guard that stops
  // covering a way to connect can't make this test the one that reaches production. Each way a test can connect is
  // tried with a name that can never resolve (.invalid, RFC 2606), and refused with the guard's message. The attempts
  // are taken so that they don't fail the run.
  assert.throws(() => loopbackOnly.check('api.vexo.co'), /loopback-only guard: a test tried to connect to api\.vexo\.co; /)
  const host = 'vexo-guard-canary.invalid'
  const message = /loopback-only guard: a test tried to connect to vexo-guard-canary\.invalid; /
  const errors = []
  const vexo = new Vexo('key', { host: `https://${host}`, flushInterval: 0, maxRetries: 0, onError: (e) => errors.push(e) })
  vexo.capture({ distinctId: 'u', event: 'a' })
  await vexo.shutdown()
  assert.equal(errors.length, 1)
  assert.match(errors[0].message, message)
  assert.equal(loopbackOnly.takeRefused().length, 2) // api.vexo.co, then the client's batch
  const tls = require('node:tls')
  const attempts = {
    'fetch()': () => fetch(`https://${host}/v1/batch`),
    'net.connect': () => net.connect(443, host),
    'net.connect with a port string': () => net.connect(' 443', host),
    'net.createConnection': () => net.createConnection({ host, port: 443 }),
    'new net.Socket().connect': () => new net.Socket().connect(443, host),
    'tls.connect': () => tls.connect({ host, port: 443 }),
    'tls.connect with a port and options': () => tls.connect(443, { host }),
    'http.get': () => http.get(`http://${host}/`),
    'https.get': () => require('node:https').get(`https://${host}/`)
  }
  for (const [name, attempt] of Object.entries(attempts)) {
    try {
      const outcome = attempt()
      outcome?.on?.('error', () => {})
      await outcome?.catch?.(() => {})
    } catch {}
    const refused = loopbackOnly.takeRefused()
    assert.equal(refused.length, 1, name)
    assert.match(refused[0].message, message, name)
  }
})

test('the loopback-only guard fails the run when a refusal is left', () => {
  // A refusal that no test takes fails the process, even when the code that tried caught the error.
  const script = "try { require('node:net').connect(443, 'vexo-guard-canary.invalid') } catch {}"
  const child = spawnSync(process.execPath, ['--require', require.resolve('./loopback-only'), '-e', script],
    { encoding: 'utf8', timeout: 30000 })
  assert.equal(child.status, 1, child.stderr)
  assert.match(child.stderr, /loopback-only guard: a test tried to connect to vexo-guard-canary\.invalid; /)
})

test('the loopback-only guard refuses a host behind a proxy from the environment', () => {
  // With NODE_USE_ENV_PROXY (Node 24), node:http and fetch() send through HTTP_PROXY, and a socket would see only the
  // proxy (a closed local port here): node:http's proxy is off, and fetch() checks its URL. Node before 24 has no such
  // proxy, so both are refused at the socket.
  for (const script of ["require('node:http').get('http://vexo-guard-canary.invalid/').on('error', () => {})",
    "require('node:https').get('https://vexo-guard-canary.invalid/').on('error', () => {})",
    "fetch('http://vexo-guard-canary.invalid/').catch(() => {})"]) {
    const child = spawnSync(process.execPath, ['--require', require.resolve('./loopback-only'), '-e', script], {
      encoding: 'utf8',
      timeout: 30000,
      env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '' }
    })
    assert.equal(child.status, 1, script + '\n' + child.stderr)
    assert.match(child.stderr, /loopback-only guard: a test tried to connect to vexo-guard-canary\.invalid; /, script)
  }
})

test('takes the default for a numeric option that is not a number', async (t) => {
  // Number() of an unset environment variable is NaN, which made every comparison false: flush() sent empty batches
  // without end, and a batch that kept failing was retried without end, with nothing reported.
  const api = await fakeApi(Array.from({ length: 5 }, () => ({ status: 500, headers: { 'Retry-After': '0' } })))
  t.after(api.close)
  const names = ['flushAt', 'flushInterval', 'maxRetries', 'maxQueueSize', 'timeout', 'shutdownTimeout']
  const { vexo, errors } = client(api.host, Object.fromEntries(names.map((name) => [name, Number(undefined)])))
  t.after(() => vexo.shutdown())
  const hung = new Promise((resolve) => setTimeout(resolve, 5000, 'hung').unref())

  vexo.capture({ distinctId: 'u', event: 'a' })

  assert.notEqual(await Promise.race([vexo.flush(), hung]), 'hung')
  assert.equal(api.requests.length, 4) // the default 3 retries
  assert.deepEqual(errors.map((error) => error.status), [500])
})

test('takes the default for a numeric option that is blank or not a number, and caps a timer', () => {
  // Number('') of an empty environment variable is 0, which dropped every capture as over the queue, or failed every
  // request as timed out. A timer of 2 ** 31 ms or more (Infinity, say) fires at once: shutdown dropped the batch.
  // Nothing is captured, and the host is a closed local port.
  const defaults = { flushAt: 100, flushInterval: 10000, maxRetries: 3, maxQueueSize: 10000, timeout: 10000, shutdownTimeout: 10000 }
  const host = 'http://127.0.0.1:9'
  const options = (value) => Object.fromEntries(Object.keys(defaults).map((name) => [name, value]))
  const values = (vexo) => Object.fromEntries(Object.keys(defaults).map((name) => [name, vexo[name]]))
  for (const value of [NaN, null, undefined, '', ' \n', 'x']) {
    const vexo = new Vexo('key', { host, ...options(value) })
    assert.deepEqual(values(vexo), defaults, JSON.stringify(value))
    vexo.shutdown()
  }
  for (const value of [Infinity, 2 ** 31, '1e12']) {
    const vexo = new Vexo('key', { host, flushInterval: value, timeout: value, shutdownTimeout: value })
    assert.deepEqual([vexo.flushInterval, vexo.timeout, vexo.shutdownTimeout], [2 ** 31 - 1, 2 ** 31 - 1, 2 ** 31 - 1])
    vexo.shutdown()
  }
})

test('names what reading a 2xx body rejected with, whatever it is', async (t) => {
  // A wrapped or mocked Response's text() can reject with any value. fetch() is stubbed: nothing leaves the process.
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  for (const reason of [undefined, null, 'stream reset', new Error('stream reset')]) {
    globalThis.fetch = async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => { throw reason } })
    const errors = []
    const vexo = new Vexo('key', { host: 'https://example.test', flushInterval: 0, maxRetries: 0, onError: (error) => errors.push(error) })
    vexo.capture({ distinctId: 'u', event: 'a' })
    await vexo.shutdown()

    const named = reason instanceof Error ? reason.message : String(reason)
    assert.deepEqual(errors.map((error) => [error.message, error.cause]),
      [[`vexo: batch sent, but its HTTP 200 response couldn't be read: ${named}`, reason]])
  }
})

test('reports a batch whose fetch() rejects with a value that cannot take the batch, and keeps sending', async (t) => {
  // A wrapped or mocked fetch() can reject with a string, or an object whose batch is read-only: it's wrapped.
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  const readOnly = { message: 'read-only', get batch () { return [] } }
  for (const [thrown, message] of [['network down', 'network down'], [readOnly, 'read-only']]) {
    const api = await fakeApi()
    t.after(api.close)
    const errors = []
    const vexo = new Vexo('key', { host: api.host, flushInterval: 0, maxRetries: 0, onError: (error) => errors.push(error) })

    globalThis.fetch = async () => { throw thrown }
    vexo.capture({ distinctId: 'u', event: 'a' })
    await vexo.flush()
    globalThis.fetch = realFetch
    vexo.capture({ distinctId: 'u', event: 'b' })
    await vexo.shutdown()

    assert.deepEqual(errors.map((error) => [error.message, error.cause, error.batch.map((m) => m.event)]),
      [[`vexo: batch not sent: ${message}`, thrown, ['a']]], message)
    assert.deepEqual(api.requests.map((request) => request.body.batch[0].event), ['b'], message)
  }
})

test('the ES module entry exports the same client as the CommonJS build', async () => {
  const esm = await import('../index.mjs')
  assert.deepEqual(Object.getOwnPropertyNames(esm.Vexo.prototype), Object.getOwnPropertyNames(Vexo.prototype))
})

test('flushes when the queue reaches flushAt', async (t) => {
  const api = await fakeApi()
  t.after(api.close)
  const { vexo } = client(api.host, { flushAt: 2 })

  vexo.capture({ distinctId: 'u', event: 'a' })
  vexo.capture({ distinctId: 'u', event: 'b' })
  await vexo.pending
  assert.equal(api.requests.length, 1)
  assert.equal(api.requests[0].body.batch.length, 2)
  await vexo.shutdown()
})

test('flushes on the interval', async (t) => {
  const api = await fakeApi()
  t.after(api.close)
  const { vexo } = client(api.host, { flushInterval: 20 })

  vexo.capture({ distinctId: 'u', event: 'a' })
  await new Promise((resolve) => setTimeout(resolve, 100))
  await vexo.pending
  assert.equal(api.requests.length, 1)
  await vexo.shutdown()
})

test('flushInterval 0 starts no timer, so only flush() sends', async (t) => {
  const api = await fakeApi()
  t.after(api.close)
  const { vexo } = client(api.host, { flushInterval: 0 })

  vexo.capture({ distinctId: 'u', event: 'a' })
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(api.requests.length, 0)
  await vexo.flush()
  assert.equal(api.requests.length, 1)
  await vexo.shutdown()
})

test('shutdown removes the client\'s beforeExit listener', async (t) => {
  const api = await fakeApi()
  t.after(api.close)
  const before = process.listenerCount('beforeExit')
  const { vexo } = client(api.host)
  assert.equal(process.listenerCount('beforeExit'), before + 1)
  await vexo.shutdown()
  assert.equal(process.listenerCount('beforeExit'), before)
})

test('retries 503 and 429 with the same batch', async (t) => {
  const api = await fakeApi([
    { status: 503, headers: { 'Retry-After': '0' }, body: { success: false } },
    { status: 429, headers: { 'Retry-After': '0' }, body: { success: false } }
  ])
  t.after(api.close)
  const { vexo, errors } = client(api.host)

  vexo.capture({ distinctId: 'u', event: 'a' })
  await vexo.shutdown()

  assert.equal(api.requests.length, 3)
  assert.equal(api.requests[2].body.batch[0].messageId, api.requests[0].body.batch[0].messageId)
  assert.deepEqual(errors, [])
})

test('does not retry a 4xx and reports it', async (t) => {
  const api = await fakeApi([{ status: 401, body: { success: false, message: 'Permission denied' } }])
  t.after(api.close)
  const { vexo, errors } = client(api.host)

  vexo.capture({ distinctId: 'u', event: 'a' })
  await vexo.shutdown()

  assert.equal(api.requests.length, 1)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].status, 401)
  assert.equal(errors[0].batch.length, 1)
  assert.match(errors[0].message, /^vexo: batch rejected with HTTP 401: .*Permission denied/)
})

test('gives up after maxRetries', async (t) => {
  const api = await fakeApi(Array.from({ length: 5 }, () => ({ status: 500, headers: { 'Retry-After': '0' } })))
  t.after(api.close)
  const { vexo, errors } = client(api.host, { maxRetries: 2 })

  vexo.capture({ distinctId: 'u', event: 'a' })
  await vexo.shutdown()

  assert.equal(api.requests.length, 3)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].status, 500)
})

test('reports the messages the server dropped', async (t) => {
  const api = await fakeApi([{
    status: 200,
    body: { success: true, code: 200, data: { accepted: 1, dropped: [{ index: 1, reason: 'Json node cannot exceed 65536 length' }] } }
  }])
  t.after(api.close)
  const { vexo, errors } = client(api.host)

  vexo.capture({ distinctId: 'u', event: 'ok' })
  vexo.capture({ distinctId: 'u', event: 'too_big' })
  await vexo.shutdown()

  assert.equal(errors.length, 1)
  assert.equal(errors[0].dropped[0].message.event, 'too_big')
  assert.match(errors[0].dropped[0].reason, /65536/)
})

test('rejects messages without a distinctId and after shutdown', async (t) => {
  const api = await fakeApi()
  t.after(api.close)
  const { vexo, errors } = client(api.host)

  vexo.capture({ event: 'a' })
  vexo.identify({ traits: { plan: 'pro' } })
  await vexo.shutdown()
  vexo.capture({ distinctId: 'u', event: 'late' })
  vexo.capture({ event: 'late_and_invalid' })

  assert.equal(api.requests.length, 0)
  assert.deepEqual(errors.map((e) => e.message), [
    'vexo: capture needs a distinctId and an event',
    'vexo: identify needs a distinctId',
    'vexo: the client is shut down; message dropped',
    'vexo: the client is shut down; message dropped'
  ])
})

test('drops messages once the queue is full', async (t) => {
  const api = await fakeApi()
  t.after(api.close)
  const { vexo, errors } = client(api.host, { maxQueueSize: 1 })

  vexo.capture({ distinctId: 'u', event: 'a' })
  vexo.capture({ distinctId: 'u', event: 'b' })
  await vexo.shutdown()

  assert.equal(api.requests[0].body.batch.length, 1)
  assert.match(errors[0].message, /queue is full/)
})

test('treats capture(null) and identify(null) as a reported no-op', async (t) => {
  const api = await fakeApi()
  t.after(api.close)
  const { vexo, errors } = client(api.host)

  vexo.capture(null)
  vexo.identify(null)
  vexo.capture()
  await vexo.shutdown()

  assert.equal(api.requests.length, 0)
  assert.equal(errors.length, 3)
})

test('drops only the message that cannot be serialized', async (t) => {
  const api = await fakeApi()
  t.after(api.close)
  const { vexo, errors } = client(api.host)

  vexo.capture({ distinctId: 'u', event: 'ok' })
  vexo.capture({ distinctId: 'u', event: 'big_int', properties: { amount: 10n } })
  await vexo.shutdown()

  assert.equal(api.requests.length, 1)
  assert.deepEqual(api.requests[0].body.batch.map((m) => m.event), ['ok'])
  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /JSON/)
})

test('drops a message with NaN or Infinity instead of sending null', async (t) => {
  const api = await fakeApi()
  t.after(api.close)
  const { vexo, errors } = client(api.host)

  vexo.capture({ distinctId: 'u', event: 'nan', properties: { x: NaN } })
  vexo.capture({ distinctId: 'u', event: 'inf', properties: { nested: { x: -Infinity } } })
  vexo.capture({ distinctId: 'u', event: 'ok', properties: { x: 1.5 } })
  await vexo.shutdown()

  assert.deepEqual(api.requests[0].body.batch.map((m) => m.event), ['ok'])
  assert.equal(errors.length, 2)
})

test('drops a message it cannot read or convert instead of throwing', async (t) => {
  const api = await fakeApi()
  t.after(api.close)
  const { vexo, errors } = client(api.host)
  // What querystring.parse returns, and so Express 5's req.query: String() of it throws a TypeError.
  const query = Object.create(null)
  query.user = 'u'

  vexo.capture({ distinctId: query, event: 'null_prototype_id' })
  vexo.capture({ distinctId: 'u', event: query })
  vexo.capture({ distinctId: 'u', event: 'null_prototype_message_id', messageId: query })
  vexo.identify({ distinctId: { toString () { throw new Error('no toString') } } })
  vexo.capture({ get distinctId () { throw new Error('getter') }, event: 'throwing_getter' })
  vexo.capture({ distinctId: 'u', get event () { throw 'not an Error' } }) // eslint-disable-line no-throw-literal
  const noStringForm = new Error()
  noStringForm.message = query
  vexo.capture({ distinctId: 'u', get event () { throw noStringForm } })
  vexo.capture({ distinctId: 'u', get event () { throw new Error() } })
  vexo.capture({ distinctId: 'u', event: 'throwing_to_json', properties: { toJSON () { throw new Error('no JSON') } } })
  vexo.capture({ distinctId: 'u', event: 'to_json_throws_null', properties: { toJSON () { throw null } } }) // eslint-disable-line no-throw-literal
  vexo.capture({ distinctId: 'u', event: 'nan_time', timestamp: NaN })
  vexo.capture({ distinctId: 'u', event: 'invalid_date', timestamp: new Date('not a date') })
  const { proxy: revoked, revoke } = Proxy.revocable({}, {})
  revoke()
  vexo.capture({ distinctId: 'u', get event () { throw revoked } })
  vexo.capture({ distinctId: 'u', get event () { throw null } }) // eslint-disable-line no-throw-literal
  vexo.capture({ distinctId: 'u', event: 'invalid_date_property', properties: { at: new Date('not a date') } })
  vexo.identify({ distinctId: 'u', traits: { dates: [new Date(0), new Date(NaN)] } })
  vexo.capture({ distinctId: 'u', event: 'other_realm', properties: { at: vm.runInNewContext('new Date(NaN)') } })
  vexo.capture({ distinctId: 'u', event: 'invalid_library_date', properties: { at: { toJSON () { return null } } } })
  class Cents extends Number { valueOf () { return super.valueOf() / 100 } }
  vexo.capture({ distinctId: 'u', event: 'ok', properties: { at: new Date(0), none: null, boxed: new Number(1.5), cents: new Cents(4990), claims: { [Symbol.toStringTag]: 'Number', a: 1 } } }) // eslint-disable-line no-new-wrappers
  await vexo.shutdown()

  assert.deepEqual(api.requests[0].body.batch.map((m) => m.event), ['ok'])
  assert.deepEqual(api.requests[0].body.batch[0].properties, { at: '1970-01-01T00:00:00.000Z', none: null, boxed: 1.5, cents: 49.9, claims: { a: 1 } })
  const read = "vexo: message dropped, it can't be read or converted: "
  const json = "vexo: message dropped, it can't be sent as JSON: "
  assert.deepEqual(errors.map((e) => e.message), [
    read + 'Cannot convert object to primitive value',
    read + 'Cannot convert object to primitive value',
    read + 'Cannot convert object to primitive value',
    read + 'no toString',
    read + 'getter',
    read + 'not an Error',
    read + 'a value with no string form was thrown',
    read + 'Error',
    json + 'no JSON',
    json + 'null',
    json + "timestamp is NaN, which JSON can't represent",
    json + "timestamp is NaN, which JSON can't represent",
    read + 'a value with no string form was thrown',
    read + 'null',
    json + 'at becomes null in JSON, as an invalid date does',
    json + '1 becomes null in JSON, as an invalid date does',
    json + 'at becomes null in JSON, as an invalid date does',
    json + 'at becomes null in JSON, as an invalid date does'
  ])
  assert.ok(errors.every((error) => error instanceof Error))
})

test('splits batches so each request body stays under 5 MB', async (t) => {
  const api = await fakeApi()
  t.after(api.close)
  const { vexo, errors } = client(api.host)
  const blob = 'x'.repeat(2 * 1024 * 1024)

  for (let i = 0; i < 3; i++) {
    vexo.capture({ distinctId: 'u', event: `e${i}`, properties: { blob } })
  }
  await vexo.shutdown()

  assert.deepEqual(api.requests.map((r) => r.body.batch.length), [2, 1])
  assert.deepEqual(errors, [])
})

test('sends again only the messages the server reports as failed', async (t) => {
  const api = await fakeApi([{
    status: 200,
    headers: {},
    body: { success: true, code: 200, data: { accepted: 1, dropped: [], failed: [{ index: 1, reason: 'Storing failed; retry' }] } }
  }])
  t.after(api.close)
  const { vexo, errors } = client(api.host)

  vexo.capture({ distinctId: 'a', event: 'stored' })
  vexo.capture({ distinctId: 'b', event: 'failed_once' })
  const started = Date.now()
  await vexo.shutdown()

  assert.equal(api.requests.length, 2)
  assert.deepEqual(api.requests[1].body.batch.map((m) => m.event), ['failed_once'])
  assert.equal(api.requests[1].body.batch[0].messageId, api.requests[0].body.batch[1].messageId)
  assert.ok(Date.now() - started < 3000)
  assert.deepEqual(errors, [])
})

test('reports a failed entry that names no message of the batch at once', async (t) => {
  // A failed entry that names no message of the batch (an index past it, one that isn't an integer, or none, or an
  // entry that isn't an object) can't be resent, so it's reported at once; the entries that name a message are resent
  // as before. A dropped or failed list that isn't an array counts as nothing dropped or failed (SPEC W6).
  const cases = [
    ['no entry names a message', [{ index: 7, reason: 'gone' }, { reason: 'no index' }], 1,
      ['a', 'b'], [['vexo: the server could not store 2 message(s): gone', [['gone', undefined], ['no index', undefined]]]]],
    ['another entry is resent', [{ index: 1, reason: 'retry' }, { index: -1, reason: 'gone' }], 1,
      ['a', 'b', 'b'], [['vexo: the server could not store 1 message(s): gone', [['gone', undefined]]]]],
    ['none names a message on the last attempt', [{ index: 7, reason: 'gone' }], 0,
      ['a', 'b'], [['vexo: the server could not store 1 message(s): gone', [['gone', undefined]]]]],
    ['with another on the last attempt', [{ index: 1, reason: 'retry' }, { index: 7, reason: 'gone' }], 0,
      ['a', 'b'], [['vexo: the server could not store 2 message(s): retry', [['retry', 'b'], ['gone', undefined]]]]],
    ['an index that names an array property', [{ index: 'constructor', reason: 'gone' }, { index: 'length', reason: 'gone' }], 1,
      ['a', 'b'], [['vexo: the server could not store 2 message(s): gone', [['gone', undefined], ['gone', undefined]]]]],
    ['an index that is a numeric string', [{ index: '0', reason: 'gone' }, { index: 1, reason: 'retry' }], 1,
      ['a', 'b', 'b'], [['vexo: the server could not store 1 message(s): gone', [['gone', undefined]]]]],
    ['an entry that is not an object', [null, { index: 1, reason: 'retry' }], 1,
      ['a', 'b', 'b'], [['vexo: the server could not store 1 message(s): undefined', [[undefined, undefined]]]]],
    ['a list that is not an array', { index: 0, reason: 'retry' }, 1, ['a', 'b'], []],
    ['a dropped list that is not an array', [], 1, ['a', 'b'], [], 'gone']
  ]
  for (const [name, failed, maxRetries, events, reports, dropped = []] of cases) {
    const api = await fakeApi([{ status: 200, headers: {}, body: { success: true, code: 200, data: { accepted: 0, dropped, failed } } }])
    t.after(api.close)
    const { vexo, errors } = client(api.host, { flushAt: 2, maxRetries })

    vexo.capture({ distinctId: 'u', event: 'a' })
    vexo.capture({ distinctId: 'u', event: 'b' })
    await vexo.shutdown()

    assert.deepEqual(api.requests.flatMap((request) => request.body.batch.map((m) => m.event)), events, name)
    assert.deepEqual(errors.map((error) => [error.message, error.dropped.map((d) => [d.reason, d.message?.event])]), reports, name)
  }
})

test('reports a 2xx whose body breaks off on the last attempt as sent', async (t) => {
  const api = await fakeApi([{ status: 200, breakOff: true }])
  t.after(api.close)
  const { vexo, errors } = client(api.host, { maxRetries: 0 })

  vexo.capture({ distinctId: 'u', event: 'a' })
  await vexo.shutdown()

  assert.equal(api.requests.length, 1)
  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /^vexo: batch sent, but its HTTP 200 response couldn't be read: /)
  assert.ok(errors[0].cause)
  assert.equal(errors[0].batch.length, 1)
})

test('reports only the messages still unsent when a resend of failed messages fails', async (t) => {
  const api = await fakeApi([
    {
      status: 200,
      headers: {},
      body: { success: true, code: 200, data: { accepted: 1, dropped: [], failed: [{ index: 1, reason: 'Storing failed; retry' }] } }
    },
    { status: 500, headers: { 'Retry-After': '0' } }
  ])
  t.after(api.close)
  const { vexo, errors } = client(api.host, { maxRetries: 1 })

  vexo.capture({ distinctId: 'a', event: 'stored' })
  vexo.capture({ distinctId: 'b', event: 'failed_once' })
  await vexo.shutdown()

  assert.equal(api.requests.length, 2)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].status, 500)
  assert.deepEqual(errors[0].batch.map((m) => m.event), ['failed_once'])
})

test('stops retrying the next batches once one batch used up its retries', async (t) => {
  const api = await fakeApi(Array.from({ length: 20 }, () => ({ status: 500, headers: { 'Retry-After': '0' } })))
  t.after(api.close)
  const { vexo, errors } = client(api.host, { flushAt: 1, maxRetries: 2 })

  for (let i = 0; i < 3; i++) {
    vexo.capture({ distinctId: 'u', event: `e${i}` })
  }
  await vexo.shutdown()

  // 3 attempts for the first batch, then 1 for each of the others.
  assert.equal(api.requests.length, 5)
  assert.equal(errors.length, 3)
})

test('the shutdown deadline ends a Retry-After wait and starts no retry', async (t) => {
  const api = await fakeApi([{ status: 503, headers: { 'Retry-After': '30' }, body: { success: false } }])
  t.after(api.close)
  const { vexo, errors } = client(api.host, { flushAt: 1, shutdownTimeout: 300 })

  vexo.capture({ distinctId: 'u', event: 'a' })
  while (api.requests.length === 0) await new Promise((resolve) => setTimeout(resolve, 10))
  const started = Date.now()
  await vexo.shutdown()

  assert.ok(Date.now() - started < 1500, `shutdown took ${Date.now() - started} ms`)
  assert.equal(api.requests.length, 1)
  assert.deepEqual(errors.flatMap((e) => e.batch || []).map((m) => m.event), ['a'])
})

test('no retry starts after the shutdown deadline even when Date.now() lags the timers', async (t) => {
  // Node measures a timer from the event loop's cached time, which can trail Date.now(), so the timer that ends a wait
  // at the deadline can fire while Date.now() still reads a few milliseconds before it. The deadline must count as
  // reached anyway.
  const api = await fakeApi([{ status: 503, headers: { 'Retry-After': '30' }, body: { success: false } }])
  t.after(api.close)
  const { vexo } = client(api.host, { flushAt: 1, shutdownTimeout: 200 })

  vexo.capture({ distinctId: 'u', event: 'a' })
  while (api.requests.length === 0) await new Promise((resolve) => setTimeout(resolve, 10))
  const done = vexo.shutdown() // sets the deadline from the real clock
  const realNow = Date.now
  Date.now = () => realNow() - 20 // from here on, Date.now() trails the timers by 20 ms
  t.after(() => { Date.now = realNow })
  await done

  assert.equal(api.requests.length, 1)
})

test('shutdown gives up at shutdownTimeout when the API is unreachable', async () => {
  const port = await freePort()
  const { vexo, errors } = client(`http://127.0.0.1:${port}`, { flushAt: 1, timeout: 500, shutdownTimeout: 1000 })

  for (let i = 0; i < 5; i++) {
    vexo.capture({ distinctId: 'u', event: `e${i}` })
  }
  const started = Date.now()
  await vexo.shutdown()

  assert.ok(Date.now() - started < 2000, `shutdown took ${Date.now() - started} ms`)
  assert.ok(errors.some((e) => /deadline/.test(e.message)))
})

// A port with nothing listening, so connections are refused.
async function freePort () {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

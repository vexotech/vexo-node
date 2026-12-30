'use strict'
// Generated from index.mjs by `npm run build`. Edit index.mjs, not this file.

// The source of the package: ES module, Web APIs only, so it runs on Node.js, Deno, Bun, Cloudflare Workers, and
// Vercel Edge. index.js is its CommonJS build (npm run build).
const VERSION = '0.1.2' // the package.json version; a test keeps them equal
const DEFAULT_HOST = 'https://api.vexo.co'
// The server rejects a batch of more than 500 messages or a body over 5 MB.
const MAX_BATCH_SIZE = 500
// The longest a timer waits, in ms: one of 2 ** 31 ms or more (Infinity, say) fires at once.
const MAX_DELAY = 2 ** 31 - 1
const MAX_BODY_BYTES = 5 * 1024 * 1024
const BATCH_ENVELOPE_BYTES = '{"batch":[]}'.length
const encoder = new TextEncoder()
const MAX_BACKOFF_MS = 30000

// A message that capture() or identify() rejects; reported to onError as is.
class InvalidMessage extends Error {}

class Vexo {
  /**
   * @param {string} apiKey your app's Vexo API key
   * @param {object} [options]
   */
  constructor (apiKey, options = {}) {
    if (!apiKey) {
      throw new Error('vexo: an API key is required')
    }
    this.apiKey = apiKey
    // A host that's empty or only whitespace selects the default. Any other loses whitespace and slashes at its end, in
    // any mix, as a .env file can leave them, which would land in the request's path; one of only slashes isn't a URL
    // (SPEC W3). String(): a URL object, or another value with a string form, works; one with none (or whose toString
    // throws) isn't a URL either, so it's taken as a host of only a slash: each batch is reported.
    let host
    try {
      host = String(options.host || '').trim()
    } catch {
      host = '/'
    }
    this.host = host ? host.replace(/[\s/]+$/, '') : DEFAULT_HOST // public: callers may read it
    this.url = isHttpUrl(this.host) ? `${this.host}/v1/batch` : null // null: send() reports each batch
    this.flushAt = Math.max(1, Math.min(numberOr(options.flushAt, 100), MAX_BATCH_SIZE))
    this.flushInterval = Math.min(numberOr(options.flushInterval, 10000), MAX_DELAY)
    this.maxRetries = numberOr(options.maxRetries, 3)
    this.maxQueueSize = numberOr(options.maxQueueSize, 10000)
    this.timeout = Math.min(numberOr(options.timeout, 10000), MAX_DELAY)
    this.shutdownTimeout = Math.min(numberOr(options.shutdownTimeout, 10000), MAX_DELAY)
    this.onError = options.onError || ((error) => console.error(`[vexo] ${error.message}`))

    this.queue = []
    this.closed = false
    this.pending = Promise.resolve()
    // Set by a batch that used up its retries: later batches get one attempt until a request succeeds.
    this.circuitOpen = false
    this.deadline = null
    // Set once the deadline ends a wait or interrupt() runs, so the deadline counts as reached even when Date.now()
    // trails the timer that ended the wait (Node measures timers from the event loop's cached time).
    this.deadlineReached = false
    this.inflight = new Set()
    // flushInterval 0: no timer, for runtimes without a long-lived process; send with flush() in each request.
    if (this.flushInterval > 0) {
      this.timer = unref(setInterval(() => this.flush(), this.flushInterval))
    }
    // A Node.js or Bun script that ends without calling shutdown() still sends what it queued.
    this.exitHook = () => this.shutdown()
    globalThis.process?.once?.('beforeExit', this.exitHook)
  }

  /**
   * Queues an event. `timestamp` (Date, ISO 8601 string or epoch ms) defaults to now. `messageId` defaults to a
   * random UUID; pass your own (an order ID, say) to dedupe across your own retries.
   */
  capture (message) {
    this.enqueue(() => {
      const { distinctId, event, properties, timestamp, messageId } = message || {}
      if (!distinctId || !event) {
        throw new InvalidMessage('vexo: capture needs a distinctId and an event')
      }
      return {
        type: 'capture',
        distinctId: String(distinctId),
        event: String(event),
        properties: properties || {},
        timestamp: epochMillis(timestamp),
        messageId
      }
    })
  }

  /** Queues an identify: merges `traits` into the person with this distinct id. */
  identify (message) {
    this.enqueue(() => {
      const { distinctId, traits } = message || {}
      if (!distinctId) {
        throw new InvalidMessage('vexo: identify needs a distinctId')
      }
      return { type: 'identify', distinctId: String(distinctId), traits: traits || {} }
    })
  }

  /** Sends everything queued. Resolves when the queue is empty; send failures go to onError. */
  flush () {
    this.pending = this.pending.then(() => this.drain())
    return this.pending
  }

  /**
   * Stops the interval timer and sends everything queued, giving up after `shutdownTimeout` ms: what is still queued
   * then is dropped and reported to onError. Call it before your process exits.
   */
  async shutdown () {
    if (!this.closed) {
      this.closed = true
      clearInterval(this.timer)
      // A client created per request (a serverless handler, say) mustn't leave a listener behind.
      globalThis.process?.off?.('beforeExit', this.exitHook)
      this.deadline = Date.now() + this.shutdownTimeout
      unref(setTimeout(() => this.interrupt(), this.shutdownTimeout))
    }
    await this.flush()
  }

  // Queues the message that build() returns. Never throws: a message that is invalid, or that holds a value that
  // can't be read or converted, is dropped and reported to onError.
  enqueue (build) {
    if (this.closed) {
      this.notify(new Error('vexo: the client is shut down; message dropped'))
      return
    }
    if (this.queue.length >= this.maxQueueSize) {
      this.notify(new Error('vexo: the queue is full; message dropped'))
      return
    }
    const entry = {}
    try {
      entry.message = build()
      entry.message.messageId = entry.message.messageId ? String(entry.message.messageId) : randomUUID()
    } catch (error) {
      this.notify(invalidMessage(error) ??
        new Error(`vexo: message dropped, it can't be read or converted: ${thrownReason(error)}`))
      return
    }
    try {
      entry.json = JSON.stringify(entry.message, noSilentNull)
    } catch (error) {
      this.notify(new Error(`vexo: message dropped, it can't be sent as JSON: ${thrownReason(error)}`))
      return
    }
    entry.bytes = encoder.encode(entry.json).length
    if (entry.bytes + BATCH_ENVELOPE_BYTES > MAX_BODY_BYTES) {
      this.notify(new Error('vexo: message dropped, it is larger than 5 MB'))
      return
    }
    this.queue.push(entry)
    if (this.queue.length >= this.flushAt) {
      this.flush()
    }
  }

  async drain () {
    while (this.queue.length > 0) {
      if (this.deadlinePassed()) {
        const dropped = this.queue.splice(0)
        const error = new Error(`vexo: shutdown deadline reached; ${dropped.length} message(s) dropped`)
        error.batch = dropped.map((entry) => entry.message)
        this.notify(error)
        return
      }
      const batch = this.nextBatch()
      try {
        await this.send(batch)
      } catch (thrown) {
        // fetch() can reject with any value (a wrapped or mocked one, say). One that can't take the batch (a primitive,
        // a frozen object, a read-only batch) would throw here, and every later flush would reject: it's wrapped.
        const messages = batch.map((entry) => entry.message)
        let error = thrown
        try {
          error.batch = messages
        } catch {
          error = new Error(`vexo: batch not sent: ${thrownReason(thrown)}`, { cause: thrown })
          error.batch = messages
        }
        this.notify(error)
      }
    }
  }

  // Up to flushAt messages that fit in one request body.
  nextBatch () {
    let bytes = BATCH_ENVELOPE_BYTES
    let count = 0
    while (count < this.queue.length && count < this.flushAt && bytes + this.queue[count].bytes + count <= MAX_BODY_BYTES) {
      bytes += this.queue[count].bytes
      count++
    }
    return this.queue.splice(0, count)
  }

  // POST /v1/batch. Network errors, 429 and 5xx are retried with exponential backoff (or the server's Retry-After);
  // messages the server reports as failed are sent again the same way. Dropped messages are reported, not retried.
  async send (batch) {
    // fetch() fails every batch to a host that isn't an http or https URL, or that holds a user name or password, as if
    // the network were down, and answers 200 for a data: URL without sending anything (SPEC W3): report it at once.
    if (!this.url) {
      throw new Error('vexo: batch not sent: host must be an http or https URL without a user name or password; ' +
        'check the host setting')
    }
    const maxRetries = this.circuitOpen ? 0 : this.maxRetries
    // What the last attempt failed with, if it failed as a whole: reported when the shutdown deadline ends the wait.
    let lastError
    for (let attempt = 0; ; attempt++) {
      // A backoff wait that the shutdown deadline cut short ends the batch: no attempt starts after the deadline.
      if (attempt > 0 && this.deadlinePassed()) {
        throw lastError ?? new Error('vexo: shutdown deadline reached before the batch was sent')
      }
      let response
      try {
        response = await this.post(`{"batch":[${batch.map((entry) => entry.json).join(',')}]}`)
      } catch (error) {
        if (attempt >= maxRetries || this.deadlinePassed()) {
          this.circuitOpen = true
          throw error
        }
        lastError = error
        await this.wait(backoff(attempt))
        continue
      }
      if (response.ok) {
        const envelope = parseJson(response.text)
        // The API's every answer is a JSON object with a success key. Any other body (a proxy's or a web server's page,
        // say) came from something else, which may have passed the batch on: it's reported, not retried, and the
        // circuit is left as it is (SPEC C27). An empty body (a 204, say) counts as delivered.
        if (response.text !== '' && !(envelope && typeof envelope === 'object' && 'success' in envelope)) {
          const error = new Error(`vexo: batch sent, but the HTTP ${response.status} response isn't the Vexo API's; ` +
            'check the host setting')
          error.status = response.status
          throw error
        }
        this.circuitOpen = false
        // A data that isn't an object counts as nothing dropped or failed (SPEC W6).
        const result = envelope?.data && typeof envelope.data === 'object' ? envelope.data : {}
        this.report(batch, result.dropped, 'the server dropped')
        const results = Array.isArray(result.failed) ? result.failed : []
        if (attempt >= maxRetries || this.deadlinePassed()) {
          this.report(batch, results, 'the server could not store')
          return
        }
        // An entry that names no message of the batch can't be resent, so it's reported now.
        this.report(batch, results.filter((entry) => !entryAt(batch, entry?.index)), 'the server could not store')
        const failed = results.map((entry) => entryAt(batch, entry?.index)).filter(Boolean)
        if (failed.length === 0) {
          return
        }
        // In place, so that a batch that fails later is reported with only the messages the API didn't confirm.
        batch.splice(0, batch.length, ...failed)
        lastError = undefined
        await this.wait(backoff(attempt))
        continue
      }
      const retryable = response.status === 429 || response.status >= 500
      const location = response.headers.get('location')
      const detail = response.status < 400
        ? `the SDK doesn't follow redirects; check the host setting${location ? ` (Location: ${location})` : ''}`
        : response.text
      const error = new Error(`vexo: batch rejected with HTTP ${response.status}: ${detail}`)
      error.status = response.status
      if (!retryable || attempt >= maxRetries || this.deadlinePassed()) {
        if (retryable) {
          this.circuitOpen = true
        }
        throw error
      }
      lastError = error
      await this.wait(retryAfter(response) ?? backoff(attempt))
    }
  }

  // Sends one request and reads its body, both within `timeout` ms and aborted at the shutdown deadline (SPEC C25).
  // A 2xx whose body can't be read (it breaks off, times out, or the runtime rejects its encoding) throws and counts
  // as a network error, because its lists of dropped and failed messages are lost: it is retried, or reported once
  // the retries run out, though the API took it. A resent capture is stored once (SPEC A18), and a resent identify
  // merges the same traits again. Any other status stands; if its body can't be read, with an empty body.
  async post (body) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('vexo: request timed out')), this.timeout)
    this.inflight.add(controller)
    try {
      const response = await fetch(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': this.apiKey, 'User-Agent': `vexo-node/${VERSION}` },
        body,
        signal: controller.signal,
        // A redirect is reported, not followed (SPEC C26): fetch would resend the POST as a GET without its body
        // after a 301, 302, or 303, and a 200 to that GET would count as delivered.
        redirect: 'manual'
      })
      let text = ''
      try {
        text = await response.text()
      } catch (error) {
        if (response.ok) {
          throw new Error(`vexo: batch sent, but its HTTP ${response.status} response couldn't be read: ${thrownReason(error)}`, { cause: error })
        }
      }
      return { ok: response.ok, status: response.status, headers: response.headers, text }
    } finally {
      clearTimeout(timer)
      this.inflight.delete(controller)
    }
  }

  report (batch, results, what) {
    if (Array.isArray(results) && results.length > 0) {
      const error = new Error(`vexo: ${what} ${results.length} message(s): ${results[0]?.reason}`)
      error.dropped = results.map((entry) => ({
        message: entryAt(batch, entry?.index)?.message, reason: entry?.reason
      }))
      this.notify(error)
    }
  }

  // Every report goes through here (SPEC C21). An onError that throws mustn't make capture() throw, or reject the
  // send chain, which would stop every later flush and, unhandled, end the process; nor may an async one's
  // rejection go unhandled: either is written to the console, with the report it was handling, which is lost otherwise.
  notify (error) {
    const written = (callbackError) => {
      try {
        console.error('[vexo] onError threw:', callbackError, 'while reporting:', error.message)
      } catch {} // a thrown value whose inspection throws too: nothing more can be done
    }
    try {
      Promise.resolve(this.onError(error)).catch(written)
    } catch (callbackError) {
      written(callbackError)
    }
  }

  deadlinePassed () {
    return this.deadlineReached || (this.deadline !== null && Date.now() >= this.deadline)
  }

  // Sleeps, but never past the shutdown deadline.
  wait (ms) {
    const remaining = this.deadline === null ? ms : Math.max(0, this.deadline - Date.now())
    return new Promise((resolve) => {
      const cutShort = remaining < ms
      const timer = setTimeout(() => {
        if (cutShort) {
          this.deadlineReached = true
        }
        resolve()
      }, Math.min(ms, remaining))
      this.wake = () => {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  // At the shutdown deadline: abort the request in flight and end any backoff wait.
  interrupt () {
    this.deadlineReached = true
    this.inflight.forEach((controller) => controller.abort(new Error('vexo: shutdown deadline reached')))
    if (this.wake) {
      this.wake()
    }
  }
}

// A Node.js or Bun timer has unref(); Deno's is a number for Deno.unrefTimer(); Workers and Vercel Edge have neither.
function unref (timer) {
  if (typeof timer?.unref === 'function') {
    timer.unref()
  } else {
    globalThis.Deno?.unrefTimer?.(timer)
  }
  return timer
}

// ponytail: Math.random fallback only where crypto.randomUUID is missing (Node.js 18 without
// --experimental-global-webcrypto); fine for dedupe IDs, not for secrets.
function randomUUID () {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID()
  }
  const hex = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16))
  hex[12] = '4'
  hex[16] = '89ab'[Math.floor(Math.random() * 4)]
  return hex.join('').replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5')
}

// JSON.stringify writes NaN and Infinity as null, and so does a toJSON() that returns null, as an invalid Date's and an
// invalid dayjs, moment, or Luxon date's do. That would change the caller's data silently, so the message is dropped
// instead; the other Vexo SDKs drop NaN and Infinity too (SPEC.md M8). A boxed number such as new Number(NaN) isn't
// checked: JSON.stringify unboxes it only after this replacer, and Number.prototype.valueOf.call() could tell one
// apart only by throwing for every other object, at about ten times the cost of serializing, so it's sent as null,
// as in 0.1.0.
// this[key], the value before toJSON(), is read again only for null. In an array, undefined, a function, or a symbol
// still becomes null, which is how JSON.stringify always writes a missing value.
function noSilentNull (key, value) {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new TypeError(`${key} is ${value}, which JSON can't represent`)
  }
  if (value === null && this[key] !== null) {
    throw new TypeError(`${key} becomes null in JSON, as an invalid date does`)
  }
  return value
}

// The InvalidMessage that a builder threw, or undefined. Even instanceof can throw, for a revoked Proxy.
function invalidMessage (error) {
  try {
    return error instanceof InvalidMessage ? error : undefined
  } catch {
    return undefined
  }
}

// The text of what a getter, toString(), toJSON(), or JSON.stringify threw, which can be anything, even a value with
// no string form.
function thrownReason (error) {
  try {
    return String(error?.message || error)
  } catch {
    return 'a value with no string form was thrown'
  }
}

// Integer epoch milliseconds for a Date, a number, or the default (now); an ISO 8601 string is sent as is.
function epochMillis (timestamp) {
  if (timestamp === undefined || timestamp === null) {
    return Date.now()
  }
  if (timestamp instanceof Date) {
    return timestamp.getTime()
  }
  return typeof timestamp === 'number' ? Math.trunc(timestamp) : timestamp
}

// The body as JSON, or undefined when it isn't JSON.
function parseJson (text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// A numeric option, or `fallback` when it's missing, blank, or not a number: a raw environment value that's unset
// (undefined) or blank ('') takes the default, as does NaN (Number() of an unset one). NaN makes every comparison
// false, so flush() would send empty batches, and a failing batch be retried, without end; Number('') is 0, which
// would drop every capture as over the queue.
function numberOr (value, fallback) {
  const number = typeof value === 'string' && value.trim() === '' ? NaN : Number(value ?? fallback)
  return Number.isNaN(number) ? fallback : number
}

// An http or https URL without a user name or password: Request() refuses a URL with either.
function isHttpUrl (url) {
  try {
    const { protocol, username, password } = new URL(url)
    return (protocol === 'http:' || protocol === 'https:') && !username && !password
  } catch {
    return false
  }
}

// The queue entry that a dropped or failed entry's index names, if any. Only an integer names one, as in the Go and
// Python SDKs: 'length' or 'constructor' would name an array property, and '0' a message they don't match.
function entryAt (batch, index) {
  return Number.isInteger(index) ? batch[index] : undefined
}

function backoff (attempt) {
  const base = Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS)
  return base / 2 + Math.random() * base / 2
}

function retryAfter (response) {
  const seconds = Number(response.headers.get('retry-after'))
  return response.headers.has('retry-after') && Number.isFinite(seconds) ? Math.min(seconds * 1000, 60000) : null
}

module.exports = { Vexo }

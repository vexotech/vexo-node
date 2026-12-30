'use strict'

// Tests may connect only to this machine: a connection to any other host fails before a byte leaves the process, so
// no test can reach Vexo's production API (api.vexo.co, the default host), as tests did once and nearly did again.
// package.json loads this before every test file, and each test file requires it too, so that no runner can leave it
// out. Each refused attempt fails the run when the process exits, unless the canary test took it.
const http = require('node:http')
const https = require('node:https')
const net = require('node:net')

const LOOPBACK = new Set(['127.0.0.1', '::1', '[::1]', 'localhost'])
let refused = []

function check (host) {
  if (LOOPBACK.has(host)) {
    return
  }
  const error = new Error(`loopback-only guard: a test tried to connect to ${host}; ` +
    'tests may connect only to 127.0.0.1, ::1 and localhost')
  refused.push(error)
  throw error
}

// Every TCP connection, from net, tls, node:http, node:https, http2 or fetch(), goes through net.Socket's connect,
// which looks the host up itself: it's checked there, with the arguments read as Node reads them. A Unix socket's path
// stays on this machine. Behind a proxy from the environment (NODE_USE_ENV_PROXY, Node 24), a socket sees only the
// proxy, which would be asked for the real host: fetch() checks its URL first, and node:http and node:https get global
// agents without the proxy.
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const [options] = Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args)
  check(options.path ? 'localhost' : options.host || 'localhost')
  return connect.apply(this, args)
}
const fetch = globalThis.fetch
globalThis.fetch = async function loopbackOnlyFetch (input, init) {
  check(new URL(input?.url ?? String(input)).hostname)
  return fetch.call(this, input, init)
}
http.globalAgent = new http.Agent()
https.globalAgent = new https.Agent()

process.on('exit', () => {
  for (const error of refused) {
    console.error(error.stack)
    process.exitCode = 1
  }
})

// For the canary test: the check itself, and the attempts refused since the last call, which then no longer fail the run.
exports.check = check
exports.takeRefused = () => {
  const taken = refused
  refused = []
  return taken
}

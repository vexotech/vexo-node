'use strict'

// Tests may connect only to this machine: a connection to any other host fails before a byte leaves the process, so
// no test can reach Vexo's production API (api.vexo.co, the default host), as tests did once and nearly did again.
// package.json loads this before every test file, and each test file requires it too, so that no runner can leave it
// out. Each refused attempt fails the run when the process exits, unless the canary test took it.
const net = require('node:net')
const tls = require('node:tls')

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

// fetch() checks the URL before it looks the host up; net and tls, which fetch() and node:http use, check each
// connection. A Unix socket's path stays on this machine.
const fetch = globalThis.fetch
globalThis.fetch = async function loopbackOnlyFetch (input, init) {
  check(new URL(input?.url ?? String(input)).hostname)
  return fetch.call(this, input, init)
}
function host ([first, second]) {
  if (first !== null && typeof first === 'object') {
    return first.path === undefined ? first.host ?? 'localhost' : 'localhost'
  }
  if (typeof first === 'string' && !/^\d+$/.test(first)) {
    return 'localhost'
  }
  return typeof second === 'string' ? second : 'localhost'
}
for (const [module, name] of [[net, 'connect'], [net, 'createConnection'], [tls, 'connect']]) {
  const connect = module[name]
  module[name] = function (...args) {
    check(host(args))
    return connect.apply(this, args)
  }
}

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

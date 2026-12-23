// The Vercel Edge check, for the edge-runtime emulator (runtimes/check.mjs). edge-runtime runs a script, not a module,
// so check.mjs puts the SDK's CommonJS build (which defines Vexo) and VEXO_HOST before this code. One client for the
// isolate, with no timer, and waitUntil(flush()) in each request.
/* global Vexo, VEXO_HOST, EdgeRuntime */
let redirect
const vexo = new Vexo('test-key', { host: VEXO_HOST, flushInterval: 0, onError: (error) => { redirect ??= error.status ?? error.message } })

addEventListener('fetch', (event) => {
  if (new URL(event.request.url).pathname !== '/capture') {
    return event.respondWith(new Response('ready'))
  }
  // The mock redirects the first batch; the second carries the status onError got for it.
  vexo.capture({ distinctId: 'runtime-check', event: 'redirect_check' })
  event.waitUntil(vexo.flush().then(() => {
    vexo.capture({ distinctId: 'runtime-check', event: 'runtime_check', properties: { runtime: `EdgeRuntime ${EdgeRuntime}`, redirect } })
    return vexo.flush()
  }))
  event.respondWith(new Response('ok'))
})

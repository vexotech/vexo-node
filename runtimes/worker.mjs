// The Cloudflare Workers check (runtimes/check.mjs runs it with `wrangler dev`). A Worker can't keep I/O or timers
// across requests, so it creates the client in the request, with no timer, and hands shutdown() to waitUntil.
import { Vexo } from '../index.mjs'

export default {
  async fetch (request, env, ctx) {
    const url = new URL(request.url)
    if (url.pathname !== '/capture') {
      return new Response('ready')
    }
    let redirect
    const onError = (error) => { redirect ??= error.status ?? error.message }
    const vexo = new Vexo('test-key', { host: url.searchParams.get('host'), flushInterval: 0, onError })
    // The mock redirects the first batch; the second carries the status onError got for it.
    vexo.capture({ distinctId: 'runtime-check', event: 'redirect_check' })
    ctx.waitUntil(vexo.flush().then(() => {
      vexo.capture({ distinctId: 'runtime-check', event: 'runtime_check', properties: { runtime: navigator.userAgent, redirect } })
      return vexo.shutdown()
    }))
    return new Response('ok')
  }
}

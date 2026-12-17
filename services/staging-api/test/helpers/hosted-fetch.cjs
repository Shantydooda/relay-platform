'use strict';
// A fetch that sends requests for the pilot's public HTTPS origin to a local test
// server the way Render's proxy delivers them: plain HTTP inside, the public Host
// header kept, and the client address appended to X-Forwarded-For. Any other URL
// (a loopback OAuth listener, for instance) uses the real fetch.
const http = require('node:http');

function hostedFetch({ origin, port, clientAddress = () => '203.0.113.10', realFetch = globalThis.fetch }) {
  const publicOrigin = new URL(origin).origin;
  return function fetchThroughProxy(input, init = {}) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
    if (url.origin !== publicOrigin) return realFetch(input, init);
    const headers = {};
    new Headers(init.headers || {}).forEach((value, name) => { headers[name] = value; });
    const forwarded = headers['x-forwarded-for'];
    headers.host = url.host;
    // Render appends the address it saw; anything the client sent stays in front.
    headers['x-forwarded-for'] = forwarded ? `${forwarded}, ${clientAddress()}` : clientAddress();
    headers['x-forwarded-proto'] = 'https';
    const body = init.body === undefined || init.body === null ? null : Buffer.from(typeof init.body === 'string' ? init.body : String(init.body));
    if (body) headers['content-length'] = String(body.length);
    return new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port, path: url.pathname + url.search, method: init.method || 'GET', headers }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => {
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(response.headers)) {
            for (const item of Array.isArray(value) ? value : [value]) responseHeaders.append(name, item);
          }
          const empty = [101, 204, 205, 304].includes(response.statusCode);
          resolve(new Response(empty ? null : Buffer.concat(chunks), { status: response.statusCode, headers: responseHeaders }));
        });
        response.on('error', reject);
      });
      request.on('error', reject);
      if (init.signal) init.signal.addEventListener('abort', () => request.destroy(init.signal.reason), { once: true });
      if (body) request.write(body);
      request.end();
    });
  };
}

// Routes the global fetch through the proxy for the duration of a test.
function installHostedFetch(t, options) {
  const realFetch = globalThis.fetch;
  const proxied = hostedFetch({ ...options, realFetch });
  globalThis.fetch = proxied;
  t.after(() => { globalThis.fetch = realFetch; });
  return proxied;
}

module.exports = { hostedFetch, installHostedFetch };

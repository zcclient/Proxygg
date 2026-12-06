# No Kit Proxy

A fast, dependency-free web proxy you can add to any Node.js server, the same way you'd add Scramjet or Ultraviolet.

- **No dependencies.** Plain Node.js 18+. Copy the folder in and `require` it.
- **No service worker, no build step, no front-end code needed.** Any link or iframe pointing at `/p/https/example.com/` just works.
- **Fast.** It never rewrites a site's JavaScript. HTML and CSS are rewritten while they stream through, and a small injected script hooks `fetch`, XHR, WebSocket, workers, DOM URL setters, `document.cookie` and history. Images, video, JS and JSON pass through untouched and still compressed.
- **Works with:** SPAs (YouTube, Wikipedia, GitHub...), WebSockets, web workers (including blob: workers), cookies (each site gets its own jar), redirects, forms, `srcset`, import maps, `@import`, `image-set()`.

---

## Quick start (standalone)

```
cd "No Kit Proxy"
node server.js            # PORT=8080 by default
```

Then open `http://localhost:8080/?url=example.com` or `http://localhost:8080/p/https/example.com/`.

---

## Adding it to another project (instructions for an agent)

**Copy this whole folder into the project** (for example as `no-kit-proxy/`). It needs `index.js`, `lib/` and `client/`. `server.js`, `examples/` and this README are optional. Don't `npm install` anything: there are no dependencies.

Then wire it in with the **three hooks** below. All three matter.

| # | Hook | Where it goes | What it does |
|---|------|---------------|--------------|
| 1 | `proxy.middleware()` / `proxy.handleRequest(req, res)` | **First**, before body parsers, `compression()`, `helmet()` and your routes | Serves everything under the prefix (`/p/` by default) |
| 2 | `proxy.attach(server)` / `proxy.handleUpgrade(req, socket, head)` | On the Node `http.Server` | WebSockets for proxied sites |
| 3 | `proxy.fallbackMiddleware()` / `proxy.handleFallback(req, res)` | **Last**, after your routes and before your 404 handler | Catches root-relative requests that slipped past the hooks (e.g. `import "/assets/x.js"`, or reloading a proxied page) and redirects them into the proxy |

### Express

```js
const http = require('http');
const express = require('express');
const { createProxy } = require('./no-kit-proxy');

const app = express();
const proxy = createProxy({ prefix: '/p/' });

app.use(proxy.middleware());              // 1. FIRST

// ...your existing middleware and routes (express.json(), static files, pages...)

app.use(proxy.fallbackMiddleware());      // 3. LAST, before your 404 handler
app.use((req, res) => res.status(404).send('Not found'));

const server = http.createServer(app);    // or: const server = app.listen(8080)
proxy.attach(server);                     // 2. WebSockets
server.listen(8080);
```

### Plain Node `http`

```js
const http = require('http');
const { createProxy } = require('./no-kit-proxy');
const proxy = createProxy();

const server = http.createServer((req, res) => {
  if (proxy.isProxyRequest(req)) return proxy.handleRequest(req, res);  // 1
  // ...your app...
  if (proxy.handleFallback(req, res)) return;                            // 3
  res.writeHead(404); res.end('Not found');
});
proxy.attach(server);                                                    // 2
server.listen(8080);
```

### Fastify

```js
const proxy = require('./no-kit-proxy').createProxy();

fastify.addHook('onRequest', async (req, reply) => {                     // 1
  if (!proxy.isProxyRequest(req.raw)) return;
  reply.hijack();
  proxy.handleRequest(req.raw, reply.raw);
});
fastify.setNotFoundHandler((req, reply) => {                             // 3
  reply.hijack();
  if (!proxy.handleFallback(req.raw, reply.raw)) { reply.raw.writeHead(404); reply.raw.end('Not found'); }
});
proxy.attach(fastify.server);                                            // 2
```

### Other frameworks (Koa, Hono on Node, Next.js custom server, etc.)

Anything that gives you Node's raw `req`/`res` works: call `proxy.handleRequest(req, res)` for requests where `proxy.isProxyRequest(req)` is true, before anything else touches them. Call `proxy.handleFallback(req, res)` where you'd otherwise send a 404. Call `proxy.attach(server)` on the underlying `http.Server`.

### Front end

The front end only has to produce proxied URLs: `/p/` + `https` + `/` + host + path. For example, `https://example.com/a?b` becomes `/p/https/example.com/a?b`.

- On the server: `proxy.encodeUrl('example.com')` returns `'/p/https/example.com/'`.
- In the browser: see `examples/iframe-frontend.html`, a URL bar plus an `<iframe>` in about 30 lines.

Set an `<iframe src>`, a link `href` or `location.href` to that path. Nothing else is needed: no service worker registration and no bundle to include.

### Checklist for the agent

- [ ] The folder is copied in, and `require('./<folder>')` resolves to `index.js`.
- [ ] `middleware()` / `handleRequest` runs **before** any body parser (`express.json`, `express.urlencoded`, `multer`, `body-parser`). Otherwise POST bodies get eaten and logins on proxied sites break.
- [ ] It also runs before `compression()` and `helmet()`. Helmet's headers are removed on proxied responses anyway, but running first is cleaner.
- [ ] `fallbackMiddleware()` / `handleFallback` runs after the app's routes, just before the 404.
- [ ] `proxy.attach(server)` is called on the real `http.Server` (Express: the value `app.listen()` returns, or `http.createServer(app)`).
- [ ] If the project already uses `ws` / `socket.io` on the same server, they don't destroy upgrade requests for other paths. With `ws`, use `noServer: true` and route upgrades yourself: `server.on('upgrade', (req, s, h) => { if (proxy.handleUpgrade(req, s, h)) return; wss.handleUpgrade(req, s, h, (ws) => wss.emit('connection', ws, req)); })`. Socket.IO only takes `/socket.io/`, so it's fine.
- [ ] The prefix doesn't clash with an existing route (pick e.g. `'/service/'` if `/p/` is taken).
- [ ] It's deployed somewhere that runs a **long-lived Node server** (Render, Railway, Fly.io, a VPS, Replit, Koyeb...). Serverless functions (Vercel/Netlify functions, Cloudflare Workers) won't work: they can't stream or hold WebSockets.
- [ ] Test it: open `/p/https/example.com/`, then a heavy site like `/p/https/www.youtube.com/`.

---

## Options

```js
createProxy({
  prefix: '/p/',          // URL prefix for proxied pages. Everything the proxy serves lives under it.
  realPath: true,         // Show the site's real path in the address bar (see "How it works"). false = keep /p/... visible.
  compress: true,         // gzip/brotli rewritten HTML/CSS for remote visitors (skipped on localhost).
  timeout: 30000,         // ms: waiting for a site to answer a page/file request.
  apiTimeout: 300000,     // ms: uploads and fetch/XHR (long polling).
  blockHost: (host) => false,               // return true to refuse a hostname (your own blocklist).
  requestHeaders: (headers, target, req) => {},  // edit headers sent to the site (e.g. set a user-agent).
  onError: ({ status, title, detail }, res) => false, // return true if you wrote your own error page.
  cookieJar: 'nk~',       // name prefix for stored site cookies
  lastSiteCookie: '__nk_last',
});
```

## API

| Member | Description |
|--------|-------------|
| `prefix` | The normalized prefix, e.g. `'/p/'` |
| `encodeUrl(url)` | `'example.com'` → `'/p/https/example.com/'` (adds `https://` when there's no scheme) |
| `decodeUrl(path)` | `'/p/https/example.com/a'` → `'https://example.com/a'` |
| `isProxyRequest(req)` | `true` if `req.url` starts with the prefix |
| `handleRequest(req, res)` | Serves a proxied request (and the client script at `<prefix>__nk/client.js`) |
| `handleUpgrade(req, socket, head)` | Handles a proxied WebSocket. Returns `false` (and leaves the socket alone) if the path isn't under the prefix |
| `handleFallback(req, res)` | Redirects a stray root-relative request from a proxied page into the proxy. Returns `false` if it wasn't one |
| `middleware()` | Express/Connect version of `handleRequest` |
| `fallbackMiddleware()` | Express/Connect version of `handleFallback` |
| `attach(server)` | Adds the `upgrade` listener for WebSockets |

---

## How it works

```
browser ──/p/https/site.com/page──▶ handleRequest ──▶ site.com
                                     │
         HTML: streamed through the rewriter: absolute and root-relative URLs → /p/...,
               plus <base href="/p/https/site.com/page"> and <script src="/p/__nk/client.js">
         CSS:  url(), @import, image-set() rewritten
         everything else: piped through untouched
```

- **Relative URLs** need no rewriting: the proxied path keeps the real path, and the injected `<base>` keeps them inside the proxy.
- **The client script** (`client/client.js`) wraps `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `Worker`, `SharedWorker`, `sendBeacon`, `window.open`, element URL setters and `setAttribute`, `innerHTML`/`insertAdjacentHTML`/`document.write`, CSS setters, `history.pushState`, and the Navigation API. It **does not touch the site's JS source**, which is why it's fast.
- **realPath mode** (default): after load, the address bar is switched to the site's real path (`/p/https/github.com/nodejs/node` → `/nodejs/node`), so SPA routers that read `location.pathname` work. Requests that still land on the root (a reload, root-relative module imports) are sent back into the proxy by `handleFallback`, using the Referer and the `__nk_last` cookie. Set `realPath: false` to keep `/p/...` in the address bar if you prefer; some SPAs then show a "page not found" screen.
- **Workers:** worker scripts get `client/worker-hooks.js` prepended on the server. blob:/data: workers are rebuilt on the client with the hooks in front.
- **Cookies:** a site's cookies are stored on your origin as `nk~<domain>~<name>`. Only matching ones are forwarded to each site, and `document.cookie` only shows the page its own. Your app's own cookies are **never** sent to proxied sites.

## Security built in

- **No private network access:** `localhost`, `10.x`, `192.168.x`, `169.254.x` (cloud metadata), `::1`, `.local`/`.internal` etc. are refused, including hostnames that **resolve** to private IPs (DNS rebinding).
- **Real IP stays hidden:** `X-Forwarded-For`, `CF-Connecting-IP`, `X-Real-IP`, the hosting platform's headers, and high-entropy client hints are stripped before anything reaches a site.
- **CSRF protection:** requests started by other websites (`Sec-Fetch-Site: cross-site`, except top-level navigations) get no proxied cookies. WebSockets must come from your own origin.
- Service workers are disabled inside proxied pages, so a site can't install one on your origin.

**Important when your host site has its own logins:** proxied pages run on *your* origin. A proxied site's JavaScript can read your site's `localStorage` and non-`HttpOnly` cookies, and call your API as the signed-in user. Mark session cookies `HttpOnly`, and don't keep secrets in `localStorage`. Better still, mount the proxy on its own subdomain (e.g. `proxy.yoursite.com`). This applies to every proxy of this kind, Scramjet and Ultraviolet included.

## Known limitations

- In realPath mode, if a proxied site navigates to a path your app also serves (e.g. `/login`), a **reload** of that page hits your app's route instead. In-page navigation and requests are unaffected. Use `realPath: false` or a dedicated subdomain if that matters.
- Upstream requests use HTTP/1.1 with keep-alive (no HTTP/2 to sites).
- No response cache, no ad blocking, and no UI: this is just the proxy core.
- Sites with strict bot or integrity checks (some captchas, banking) may refuse to work through any proxy.

## Files

```
index.js              createProxy(): request/response handling, cookies, WebSockets, fallback
lib/rewrite.js        streaming HTML rewriter, CSS/srcset/import-map rewriting, URL mapping
lib/net.js            keep-alive agents, private-address blocking, DNS cache
client/client.js      script injected into every proxied page
client/worker-hooks.js script prepended to every worker
server.js             standalone runner (no UI)
examples/             Express integration, minimal iframe front end
```

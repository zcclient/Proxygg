'use strict';
// No Kit Proxy: a fast, dependency-free web proxy you can mount inside any Node.js server.
//
//   const { createProxy } = require('./no-kit-proxy');
//   const proxy = createProxy({ prefix: '/p/' });
//   app.use(proxy.middleware());          // before body parsers and your routes
//   app.use(proxy.fallbackMiddleware());  // after your routes, before your 404 handler
//   proxy.attach(server);                 // WebSockets
//
// See README.md for the full guide.

const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { pipeline, Transform } = require('stream');

const { makeRewrite, escapeAttr } = require('./lib/rewrite');
const { httpAgent, httpsAgent, safeLookup, isBlockedHost } = require('./lib/net');

const CLIENT_SRC = fs.readFileSync(path.join(__dirname, 'client', 'client.js'), 'utf8');
const WORKER_SRC = fs.readFileSync(path.join(__dirname, 'client', 'worker-hooks.js'), 'utf8');

const noop = () => {};
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// ---------- headers ----------
const DROP_REQ = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding',
  'upgrade', 'host', 'accept-encoding', 'cookie', 'origin', 'referer',
]);
// Headers that would leak the visitor's real IP/location (added by hosting platforms
// and CDNs), plus high-entropy client hints.
const PRIVATE_REQ = new Set([
  'forwarded', 'via', 'x-real-ip', 'true-client-ip', 'x-client-ip', 'x-cluster-client-ip', 'x-original-forwarded-for',
  'fastly-client-ip', 'x-nf-client-connection-ip', 'cdn-loop', 'rndr-id', 'render-proxy-ttl', 'x-request-start',
  'cf-connecting-ip', 'cf-connecting-ipv6', 'cf-pseudo-ipv4', 'cf-ipcountry', 'cf-ipcity', 'cf-ipcontinent',
  'cf-iplatitude', 'cf-iplongitude', 'cf-region', 'cf-region-code', 'cf-postal-code', 'cf-metro-code', 'cf-timezone',
  'cf-ray', 'cf-visitor', 'cf-worker', 'cf-ew-via', 'cf-warp-tag-id',
  'sec-ch-ua-full-version', 'sec-ch-ua-full-version-list', 'sec-ch-ua-platform-version', 'sec-ch-ua-arch',
  'sec-ch-ua-bitness', 'sec-ch-ua-model', 'sec-ch-ua-wow64', 'sec-ch-ua-form-factors', 'sec-ch-device-memory',
  'device-memory', 'sec-ch-dpr', 'dpr', 'sec-ch-viewport-width', 'sec-ch-viewport-height', 'viewport-width',
  'sec-ch-width', 'width', 'rtt', 'downlink', 'ect',
]);
const PRIVATE_REQ_PREFIX = /^(?:x-forwarded-|fly-|x-vercel-|x-appengine-|x-envoy-|x-railway-|x-azure-|x-arr-)/;
const isPrivateHeader = (k) => PRIVATE_REQ.has(k) || PRIVATE_REQ_PREFIX.test(k);

const DROP_RES = new Set([
  'content-security-policy', 'content-security-policy-report-only', 'x-frame-options', 'strict-transport-security',
  'cross-origin-opener-policy', 'cross-origin-embedder-policy', 'cross-origin-resource-policy', 'origin-agent-cluster',
  'report-to', 'reporting-endpoints', 'nel', 'alt-svc', 'clear-site-data', 'link', 'referrer-policy',
  'accept-ch', 'critical-ch',
  'connection', 'keep-alive', 'transfer-encoding', 'proxy-authenticate', 'proxy-connection', 'upgrade', 'http2-settings',
]);
// Security headers a host app (e.g. helmet) may already have set on the response,
// which would break proxied pages. Removed before a proxied response is written.
const HOST_HEADERS = ['content-security-policy', 'content-security-policy-report-only', 'cross-origin-embedder-policy',
  'cross-origin-opener-policy', 'cross-origin-resource-policy', 'origin-agent-cluster', 'referrer-policy', 'x-frame-options'];

const UPSTREAM_ENCODINGS = ['gzip', 'deflate', 'br'];
const USE_STRICT = /^(?:﻿)?(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*(['"])use strict\1[ \t]*;?/;

function normalizePrefix(p) {
  p = String(p || '/p/');
  if (!p.startsWith('/')) p = '/' + p;
  if (!p.endsWith('/')) p += '/';
  if (!/^\/[A-Za-z0-9._~\-\/]*\/$/.test(p) || p === '/') throw new Error(`No Kit Proxy: invalid prefix "${p}"`);
  return p;
}

function createProxy(options = {}) {
  const PREFIX = normalizePrefix(options.prefix);
  const REAL_PATH = options.realPath !== false;
  const COMPRESS = options.compress !== false;
  const TIMEOUT = Number(options.timeout) || 30000;          // files and pages
  const API_TIMEOUT = Number(options.apiTimeout) || 300000;  // uploads, fetch/XHR (long polling)
  const MAX_HEADER_SIZE = 256 * 1024;
  const JAR = options.cookieJar || 'nk~';
  const LAST = options.lastSiteCookie || '__nk_last';
  const CLIENT_PATH = PREFIX + '__nk/client.js';
  const blockHost = typeof options.blockHost === 'function' ? options.blockHost : null;

  const rw = makeRewrite(PREFIX);
  const { toProxyPath, fromProxyPath, rewriteCss, rewriteRefresh, HtmlRewriter } = rw;

  // Worker hooks, joined into one line (see client/worker-hooks.js).
  const WORKER_HOOKS = WORKER_SRC.replace('"__NK_PREFIX__"', () => JSON.stringify(PREFIX))
    .split('\n').filter((line) => line.trim() && !/^\s*\/\//.test(line)).map((line) => line.trim()).join(' ');
  const WORKER_PRELUDE = Buffer.from(`;${WORKER_HOOKS}(null);`);
  const CLIENT_JS = Buffer.from(CLIENT_SRC
    .replace('"__NK_CONFIG__"', () => JSON.stringify({ prefix: PREFIX, jar: JAR, last: LAST, realPath: REAL_PATH }))
    .replace('"__NK_WORKER_HOOKS__"', () => JSON.stringify(WORKER_HOOKS)));
  if (/"__NK_(?:CONFIG|WORKER_HOOKS|PREFIX)__"/.test(CLIENT_JS.toString())) throw new Error('No Kit Proxy: client script placeholders not filled in');
  const CLIENT_VER = crypto.createHash('sha1').update(CLIENT_JS).digest('hex').slice(0, 10);
  const CLIENT_GZ = zlib.gzipSync(CLIENT_JS);

  // ---------- helpers ----------
  const urlOf = (req) => req.originalUrl || req.url;
  const hostnameOf = (h) => String(h || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();

  function isLocalRequest(req) {
    const h = hostnameOf(req.headers.host);
    return h === 'localhost' || h === '127.0.0.1' || h === '::1';
  }
  function isSecureRequest(req) {
    if (req.socket && req.socket.encrypted) return true;
    if ((req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https') return true;
    const h = hostnameOf(req.headers.host);
    return h === 'localhost' || h === '127.0.0.1';
  }
  function fromOurSite(req, origin) {
    if (!origin) return true;
    let host;
    try { host = hostnameOf(new URL(origin).host); } catch { return false; }
    const fwd = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    return host === hostnameOf(req.headers.host) || (!!fwd && host === hostnameOf(fwd));
  }
  // A request another website started (CSRF): it doesn't get the proxied sites' cookies.
  function isCrossSite(req) {
    const site = req.headers['sec-fetch-site'];
    return site ? site === 'cross-site' : (req.headers.origin !== 'null' && !fromOurSite(req, req.headers.origin));
  }
  const isTopLevelLoad = (req) => (req.method === 'GET' || req.method === 'HEAD') && req.headers['sec-fetch-dest'] === 'document';

  function parseCookies(header) {
    const out = {};
    if (!header) return out;
    for (const part of header.split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    return out;
  }
  const cookiesOf = (req) => req.nkCookies || (req.nkCookies = parseCookies(req.headers.cookie));

  // ---------- cookies: every site's cookies live on our origin as <jar><domain>~<name> ----------
  function cookieKeyMatches(key, host) {
    if (key[0] === '.') {
      const d = key.slice(1);
      return host === d || host.endsWith('.' + d);
    }
    return host === key;
  }
  function rewriteSetCookie(str, target, secure) {
    const parts = str.split(';');
    const host = target.hostname;
    let key = host;
    const attrs = ['Path=/'];
    for (let i = 1; i < parts.length; i++) {
      const p = parts[i].trim();
      if (!p) continue;
      const k = p.split('=')[0].trim().toLowerCase();
      if (k === 'path') continue;
      if (k === 'domain') {
        const d = p.slice(p.indexOf('=') + 1).trim().replace(/^\./, '').toLowerCase();
        if (!d) continue;
        if (host !== d && !host.endsWith('.' + d)) return null;
        key = '.' + d;
        continue;
      }
      if (!secure && k === 'secure') continue;
      if (!secure && k === 'samesite') { attrs.push('SameSite=Lax'); continue; }
      attrs.push(p);
    }
    return [`${JAR}${key}~${parts[0].trim()}`, ...attrs].join('; ');
  }
  function forwardCookies(header, host) {
    if (!header) return '';
    const out = [];
    const n = JAR.length;
    for (const c of header.split(/;\s*/)) {
      if (!c.startsWith(JAR)) continue;
      const i = c.indexOf('~', n);
      if (i !== -1 && cookieKeyMatches(c.slice(n, i), host)) out.push(c.slice(i + 1));
    }
    return out.join('; ');
  }

  // ---------- which page made this request ----------
  function lastSite(req) {
    const last = cookiesOf(req)[LAST];
    if (!last) return null;
    try { return new URL(decodeURIComponent(last)).origin; } catch { return null; }
  }
  function realUrlFromReferer(req) {
    if (req.nkReferer !== undefined) return req.nkReferer;
    let out = null;
    const ref = req.headers.referer;
    if (ref) {
      try {
        const r = new URL(ref);
        if (hostnameOf(r.host) === hostnameOf(req.headers.host)) {
          out = fromProxyPath(r.pathname + r.search);
          // realPath mode: proxied pages show their real path (e.g. /nodejs/node) on our origin.
          if (!out && REAL_PATH && !(r.pathname === '/' && !r.search)) {
            const site = lastSite(req);
            if (site) out = new URL(r.pathname + r.search, site);
          }
        }
      } catch {}
    }
    return (req.nkReferer = out);
  }
  // What a browser sends by default (strict-origin-when-cross-origin).
  function refererFor(ref, target) {
    if (ref.protocol === 'https:' && target.protocol !== 'https:') return null;
    if (ref.origin === target.origin) return ref.origin + ref.pathname + ref.search;
    return ref.origin + '/';
  }

  function upstreamEncodings(req) {
    const accepted = new Set();
    for (const part of String(req.headers['accept-encoding'] || '').toLowerCase().split(',')) {
      const [name, ...params] = part.trim().split(';');
      const q = params.map((p) => /^\s*q\s*=\s*([\d.]+)/.exec(p)).find(Boolean);
      if (name && !(q && Number(q[1]) === 0)) accepted.add(name.trim());
    }
    const out = accepted.has('*') ? UPSTREAM_ENCODINGS : UPSTREAM_ENCODINGS.filter((e) => accepted.has(e));
    return out.length ? out.join(', ') : 'identity';
  }

  function buildRequestHeaders(req, target) {
    const h = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!DROP_REQ.has(k) && k[0] !== ':' && !isPrivateHeader(k)) h[k] = v;
    }
    h.host = target.host;
    h['accept-encoding'] = upstreamEncodings(req);
    const cookie = req.nkNoCookies ? '' : forwardCookies(req.headers.cookie, target.hostname);
    if (cookie) h.cookie = cookie;
    if (req.headers.origin) h.origin = target.origin;
    const ref = realUrlFromReferer(req);
    const referer = ref && refererFor(ref, target);
    if (referer) h.referer = referer;
    if (typeof options.requestHeaders === 'function') options.requestHeaders(h, target, req);
    return h;
  }

  // ---------- body transforms ----------
  function makeDecoder(charset) {
    try { return new TextDecoder(charset || 'utf-8'); } catch { return new TextDecoder('utf-8'); }
  }
  function decompressorFor(encoding) {
    switch (encoding) {
      case '': case 'identity': return null;
      case 'gzip': case 'x-gzip': return zlib.createGunzip();
      case 'deflate': return zlib.createInflate();
      case 'br': return zlib.createBrotliDecompress();
      default: return undefined; // unknown: don't rewrite
    }
  }
  function compressorFor(req) {
    if (!COMPRESS || isLocalRequest(req)) return [null, null];
    const accept = req.headers['accept-encoding'] || '';
    if (/\bbr\b/.test(accept)) {
      return ['br', zlib.createBrotliCompress({
        flush: zlib.constants.BROTLI_OPERATION_FLUSH,
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4, [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT },
      })];
    }
    if (/\bgzip\b/.test(accept)) return ['gzip', zlib.createGzip({ level: 5, flush: zlib.constants.Z_SYNC_FLUSH })];
    return [null, null];
  }

  function injectFor(target) {
    const p = toProxyPath(new URL(target.pathname + target.search, target));
    return `<base id="__nk_base" href="${escapeAttr(p)}"><script src="${CLIENT_PATH}?v=${CLIENT_VER}"></script>`;
  }

  class HtmlTransform extends Transform {
    constructor(target, charset) {
      super();
      this.charset = charset;
      this.dec = null;
      this.rw = new HtmlRewriter(target.href, injectFor(target));
    }
    _transform(chunk, _enc, cb) {
      if (!this.dec) {
        let cs = this.charset;
        if (!cs) {
          const head = chunk.toString('latin1', 0, Math.min(chunk.length, 2048));
          const m = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(head);
          cs = m && m[1];
        }
        this.dec = makeDecoder(cs);
      }
      const out = this.rw.push(this.dec.decode(chunk, { stream: true }));
      cb(null, out || undefined);
    }
    _flush(cb) {
      const dec = this.dec || makeDecoder(this.charset);
      const out = this.rw.push(dec.decode()) + this.rw.end();
      cb(null, out || undefined);
    }
  }

  // Stylesheets are rewritten in pieces ending at "}", so huge ones stream.
  const CSS_PIECE = 1024 * 1024;
  class CssTransform extends Transform {
    constructor(url, charset) {
      super();
      this.url = url;
      this.dec = makeDecoder(charset);
      this.text = '';
    }
    _transform(chunk, _enc, cb) {
      this.text += this.dec.decode(chunk, { stream: true });
      if (this.text.length < CSS_PIECE) return cb();
      const cut = this.text.lastIndexOf('}') + 1;
      if (!cut) return cb();
      const piece = this.text.slice(0, cut);
      this.text = this.text.slice(cut);
      cb(null, rewriteCss(piece, this.url));
    }
    _flush(cb) {
      this.text += this.dec.decode();
      cb(null, rewriteCss(this.text, this.url));
    }
  }

  // A worker's script with the worker hooks put in front (after a leading "use strict").
  class PreludeTransform extends Transform {
    constructor() {
      super();
      this.head = [];
      this.headSize = 0;
      this.started = false;
    }
    start() {
      this.started = true;
      const head = Buffer.concat(this.head);
      this.head = null;
      const m = USE_STRICT.exec(head.toString('latin1'));
      const at = m ? m[0].length : 0;
      return Buffer.concat([head.subarray(0, at), WORKER_PRELUDE, head.subarray(at)]);
    }
    _transform(chunk, _enc, cb) {
      if (this.started) return cb(null, chunk);
      this.head.push(chunk);
      this.headSize += chunk.length;
      cb(null, this.headSize < 4096 ? undefined : this.start());
    }
    _flush(cb) {
      cb(null, this.started ? undefined : this.start());
    }
  }

  // ---------- responses we make ourselves ----------
  function errorPage(res, status, title, detail) {
    if (res.headersSent) return res.destroy();
    if (typeof options.onError === 'function') {
      try { if (options.onError({ status, title, detail }, res) === true) return; } catch {}
    }
    const body = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 system-ui,sans-serif;text-align:center;padding:16px;box-sizing:border-box}h1{font-size:22px;font-weight:600;margin:0 0 6px}p{opacity:.7;margin:0 auto;max-width:440px}</style></head>
<body><div><h1>${esc(title)}</h1><p>${esc(detail)}</p></div></body></html>`;
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
  }
  function redirect(res, location) {
    res.writeHead(307, { location, 'cache-control': 'no-store' });
    res.end();
  }
  function friendlyError(err, host) {
    switch (err.code) {
      case 'ENK_BLOCKED': return [403, 'Address blocked', `${host} points to a private network, which this proxy won't open.`];
      case 'ENOTFOUND': case 'EAI_AGAIN': return [502, "Can't find this site", `We couldn't find ${host}. Check the address for typos.`];
      case 'ECONNREFUSED': return [502, 'Connection refused', `${host} refused the connection.`];
      case 'ETIMEDOUT': case 'ENK_TIMEOUT': return [504, 'Site took too long', `${host} didn't respond in time. Try again in a moment.`];
      default:
        if (/CERT|SSL|TLS/i.test(err.code || '')) return [502, 'Secure connection failed', `${host} has a problem with its security certificate.`];
        return [502, "Can't reach this site", `Something went wrong talking to ${host}.`];
    }
  }
  function blocked(host) {
    if (isBlockedHost(host)) return true;
    try { return !!(blockHost && blockHost(host)); } catch { return true; }
  }

  function serveClient(req, res) {
    const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    const etag = `"${CLIENT_VER}"`;
    const h = {
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': 'public, max-age=31536000, immutable',
      etag,
      vary: 'Accept-Encoding',
    };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, h); return res.end(); }
    if (gz) h['content-encoding'] = 'gzip';
    const body = gz ? CLIENT_GZ : CLIENT_JS;
    h['content-length'] = body.length;
    res.writeHead(200, h);
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  // ---------- the proxy ----------
  const isNavDest = (dest) => dest === 'iframe' || dest === 'frame' || dest === 'document';
  const isWorkerDest = (dest) => dest === 'worker' || dest === 'sharedworker';

  function handleRequest(req, res) {
    try {
      if (!req.headers.host && req.headers[':authority']) req.headers.host = req.headers[':authority'];
      const url = urlOf(req);
      if (url === CLIENT_PATH || url.startsWith(CLIENT_PATH + '?')) return serveClient(req, res);
      for (const k of HOST_HEADERS) res.removeHeader(k);
      // Started by another website: as if this browser had no proxied cookies at all.
      if (isCrossSite(req) && !isTopLevelLoad(req)) {
        delete req.headers.cookie;
        req.nkCookies = {};
      }
      proxyRequest(req, res, url);
    } catch (err) {
      console.error('[no-kit-proxy]', err);
      req.resume();
      errorPage(res, 500, 'Something went wrong', 'The proxy ran into a problem with this page. Try again.');
    }
  }

  function proxyRequest(req, res, url) {
    const target = fromProxyPath(url);
    if (!target) return errorPage(res, 400, 'Bad address', "That doesn't look like a valid web address.");
    const host = target.hostname.replace(/^\[|\]$/g, '');
    if (blocked(host)) {
      req.resume();
      return errorPage(res, 403, 'Address blocked', `${host} is a blocked address.`);
    }
    const dest = req.headers['sec-fetch-dest'];
    const isNav = isNavDest(dest);
    const page = realUrlFromReferer(req) || (!isNav && lastSite(req) ? new URL(lastSite(req)) : null);
    // A file an https page asks for over http://: a browser would upgrade it.
    if (target.protocol === 'http:' && dest && !isNav && page && page.protocol === 'https:' && !net.isIP(host)) {
      if (target.port === '80') target.port = '';
      target.protocol = 'https:';
    }

    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const headers = buildRequestHeaders(req, target);
    if (hasBody && !req.headers['content-length'] &&
        (req.headers['transfer-encoding'] || (req.httpVersionMajor === 2 && !(req.stream && req.stream.endAfterHeaders)))) {
      headers['transfer-encoding'] = 'chunked';
    }
    const secure = target.protocol === 'https:';
    const upReq = (secure ? https : http).request({
      protocol: target.protocol,
      host,
      port: Number(target.port) || (secure ? 443 : 80),
      path: target.pathname + target.search,
      method: req.method,
      headers,
      agent: secure ? httpsAgent : httpAgent,
      lookup: safeLookup,
      servername: secure && !net.isIP(host) ? host : undefined,
      maxHeaderSize: MAX_HEADER_SIZE,
    });
    const timeout = hasBody || !dest || dest === 'empty' ? API_TIMEOUT : TIMEOUT;
    upReq.setTimeout(timeout, () => upReq.destroy(Object.assign(new Error('timed out'), { code: 'ENK_TIMEOUT' })));
    upReq.on('response', (up) => handleResponse(req, res, up, target));
    upReq.on('error', (err) => {
      if (res.headersSent) return res.destroy();
      if (!['ENOTFOUND', 'EAI_AGAIN', 'ENK_BLOCKED', 'ECONNRESET', 'ENK_TIMEOUT'].includes(err.code)) {
        console.error(`[no-kit-proxy] ${target.host}: ${err.code || ''} ${err.message}`);
      }
      const [status, title, detail] = friendlyError(err, target.host);
      errorPage(res, status, title, detail);
    });
    res.on('close', () => { if (!res.writableFinished) upReq.destroy(); });
    if (hasBody) pipeline(req, upReq, noop);
    else upReq.end();
  }

  function handleResponse(req, res, up, target) {
    if (res.destroyed || res.writableEnded) { up.destroy(); return; }
    const status = up.statusCode;
    const secure = isSecureRequest(req);
    const dest = req.headers['sec-fetch-dest'];
    const h = {};
    for (const [k, v] of Object.entries(up.headers)) {
      if (!DROP_RES.has(k)) h[k] = v;
    }
    if (up.headers.location) {
      try { h.location = toProxyPath(new URL(up.headers.location, target)) || up.headers.location; } catch {}
    }
    if (up.headers.refresh) {
      const r = rewriteRefresh(up.headers.refresh, target.href);
      if (r) h.refresh = r;
    }
    const cookies = req.nkNoCookies ? [] : (up.headers['set-cookie'] || []).map((c) => rewriteSetCookie(c, target, secure)).filter(Boolean);
    if (cookies.length) h['set-cookie'] = cookies;
    else delete h['set-cookie'];

    const type = (up.headers['content-type'] || '').toLowerCase();
    const isHtml = /text\/html|application\/xhtml\+xml/.test(type);
    const isCss = type.includes('text/css');
    const noBody = req.method === 'HEAD' || status === 204 || status === 304 || status < 200;
    const encoding = (up.headers['content-encoding'] || '').trim().toLowerCase();
    const decompress = decompressorFor(encoding);
    const writeHead = () => {
      try { res.writeHead(status, h); return true; } catch {
        up.destroy();
        errorPage(res, 502, "Can't show this page", 'The site sent an invalid response.');
        return false;
      }
    };

    // A web worker's script: the worker hooks go in front.
    if (isWorkerDest(dest) && status === 200 && !isHtml && !isCss && !noBody && decompress !== undefined) {
      delete h['content-length'];
      delete h['content-encoding'];
      delete h['content-md5'];
      const [outEncoding, compressor] = compressorFor(req);
      if (outEncoding) h['content-encoding'] = outEncoding;
      h.vary = 'Accept-Encoding';
      if (!writeHead()) return;
      const streams = [up];
      if (decompress) streams.push(decompress);
      streams.push(new PreludeTransform());
      if (compressor) streams.push(compressor);
      streams.push(res);
      return pipeline(...streams, (err) => { if (err) res.destroy(); });
    }

    // Fast path: stream untouched (images, video, JS, JSON, fonts...). Stays compressed.
    if (!(isHtml || isCss) || noBody || decompress === undefined) {
      if (!writeHead()) return;
      return pipeline(up, res, noop);
    }

    // Rewrite path: HTML streams through the rewriter, CSS in pieces.
    const charsetMatch = /charset\s*=\s*["']?([\w-]+)/.exec(type);
    const charset = charsetMatch && charsetMatch[1];
    delete h['content-length'];
    delete h['content-encoding'];
    delete h['content-md5'];
    if (isHtml) {
      delete h.etag;
      delete h['last-modified'];
      delete h.expires;
      h['cache-control'] = 'no-cache';
      // The page's file requests must carry its full address (it says which site they're for).
      h['referrer-policy'] = 'same-origin';
    }
    h.vary = 'Accept-Encoding';
    h['content-type'] = isHtml ? 'text/html; charset=utf-8' : 'text/css; charset=utf-8';
    const [outEncoding, compressor] = compressorFor(req);
    if (outEncoding) h['content-encoding'] = outEncoding;
    if (!writeHead()) return;

    const streams = [up];
    if (decompress) streams.push(decompress);
    streams.push(isHtml ? new HtmlTransform(target, charset) : new CssTransform(target.href, charset));
    if (compressor) streams.push(compressor);
    streams.push(res);
    pipeline(...streams, (err) => { if (err) res.destroy(); });
  }

  // ---------- WebSockets: raw pass-through after rewriting the handshake ----------
  const WS_ORIGIN_RE = /([?&])__nk_origin=([^&]*)(&|$)/;
  function wsPageOrigin(req, target) {
    const m = WS_ORIGIN_RE.exec(target.search);
    let origin = null;
    if (m) {
      target.search = target.search.slice(0, m.index) + (m[3] ? m[1] : '') + target.search.slice(m.index + m[0].length);
      try {
        const raw = decodeURIComponent(m[2]);
        const u = new URL(raw);
        if ((u.protocol === 'https:' || u.protocol === 'http:') && u.origin === raw) origin = u.origin;
      } catch {}
    }
    if (origin) return origin;
    const page = realUrlFromReferer(req);
    if (page) return page.origin;
    return lastSite(req) || target.origin;
  }

  const WS_HANDSHAKE_MS = 20000;
  // Returns true if this was a proxy WebSocket (handled), false if it isn't ours.
  function handleUpgrade(req, socket, head) {
    const url = urlOf(req);
    if (!url.startsWith(PREFIX)) return false;
    socket.on('error', noop);
    try {
      // WebSockets have no CORS: only our own pages may open them.
      if (!fromOurSite(req, req.headers.origin)) { socket.destroy(); return true; }
      const target = fromProxyPath(url);
      if (!target) { socket.destroy(); return true; }
      const wsOrigin = wsPageOrigin(req, target);
      const host = target.hostname.replace(/^\[|\]$/g, '');
      if (blocked(host)) { socket.destroy(); return true; }
      const secure = target.protocol === 'https:';
      const port = Number(target.port) || (secure ? 443 : 80);
      const opts = { host, port, lookup: safeLookup };
      const up = secure
        ? tls.connect({ ...opts, servername: net.isIP(host) ? undefined : host, ALPNProtocols: ['http/1.1'] })
        : net.connect(opts);
      pipeUpgrade(req, socket, head, target, up, secure, wsOrigin);
    } catch (err) {
      console.error('[no-kit-proxy] WebSocket:', err);
      socket.destroy();
    }
    return true;
  }

  function pipeUpgrade(req, socket, head, target, up, secure, wsOrigin) {
    const kill = () => { up.destroy(); socket.destroy(); };
    up.on('error', kill);
    socket.on('error', kill);
    up.on('close', kill);
    socket.on('close', kill);
    up.setTimeout(WS_HANDSHAKE_MS, kill);
    up.once(secure ? 'secureConnect' : 'connect', () => {
      up.setNoDelay(true);
      socket.setNoDelay(true);
      let lines = `GET ${target.pathname}${target.search} HTTP/1.1\r\nHost: ${target.host}\r\n`;
      const skip = new Set(['host', 'origin', 'cookie', 'referer']);
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        const kl = k.toLowerCase();
        if (skip.has(kl) || isPrivateHeader(kl)) continue;
        lines += `${k}: ${req.rawHeaders[i + 1]}\r\n`;
      }
      lines += `Origin: ${wsOrigin || target.origin}\r\n`;
      const cookie = forwardCookies(req.headers.cookie, target.hostname);
      if (cookie) lines += `Cookie: ${cookie}\r\n`;
      up.write(lines + '\r\n');
      if (head && head.length) up.write(head);
      // The handshake answer's Set-Cookie headers go into the site's jar.
      const secureReq = isSecureRequest(req);
      let buf = Buffer.alloc(0);
      const onHead = (chunk) => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        const end = buf.indexOf('\r\n\r\n');
        if (end === -1) { if (buf.length > MAX_HEADER_SIZE) kill(); return; }
        up.removeListener('data', onHead);
        up.setTimeout(0);
        up.pause();
        const headLines = buf.subarray(0, end).toString('latin1').split('\r\n').map((line, i) => {
          const c = line.indexOf(':');
          if (i === 0 || c < 1 || line.slice(0, c).trim().toLowerCase() !== 'set-cookie') return line;
          const r = rewriteSetCookie(line.slice(c + 1).trim(), target, secureReq);
          return r ? `Set-Cookie: ${r}` : null;
        }).filter((line) => line !== null);
        socket.write(headLines.join('\r\n') + '\r\n\r\n');
        const rest = buf.subarray(end + 4);
        if (rest.length) socket.write(rest);
        buf = null;
        up.pipe(socket);
      };
      up.on('data', onHead);
      socket.pipe(up);
    });
  }

  // ---------- requests that slipped past the hooks ----------
  // Root-relative requests a proxied page makes that the hooks can't catch (module
  // imports like `import "/assets/x.js"`, and in realPath mode a reload of the page's
  // real-path address). Call this only for requests your own app didn't handle.
  // Returns true if it redirected the request into the proxy.
  function handleFallback(req, res) {
    const url = urlOf(req);
    if (url.startsWith(PREFIX) || !url.startsWith('/')) return false;
    let from = realUrlFromReferer(req);
    if (!from && REAL_PATH && isTopLevelLoad(req) && !(url === '/' || url.startsWith('/?'))) {
      const site = lastSite(req);
      if (site) from = new URL(site);
    }
    if (!from) return false;
    req.resume();
    redirect(res, toProxyPath(new URL(url, from.origin)));
    return true;
  }

  // ---------- public API ----------
  function encodeUrl(input) {
    let s = String(input || '').trim();
    if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s;
    let u;
    try { u = new URL(s); } catch { return null; }
    return toProxyPath(u);
  }
  function decodeUrl(p) {
    const u = fromProxyPath(String(p || ''));
    return u ? u.href : null;
  }
  const isProxyRequest = (req) => urlOf(req).startsWith(PREFIX);

  return {
    prefix: PREFIX,
    clientPath: CLIENT_PATH,
    encodeUrl,
    decodeUrl,
    isProxyRequest,
    handleRequest,
    handleUpgrade,
    handleFallback,
    // Express / Connect style: mount before body parsers and your routes.
    middleware() {
      return (req, res, next) => (isProxyRequest(req) ? handleRequest(req, res) : next());
    },
    // Express / Connect style: mount after your routes, before your 404 handler.
    fallbackMiddleware() {
      return (req, res, next) => (handleFallback(req, res) ? undefined : next());
    },
    // Adds a WebSocket 'upgrade' listener that only takes proxy paths.
    attach(server) {
      server.on('upgrade', (req, socket, head) => { handleUpgrade(req, socket, head); });
      return server;
    },
  };
}

module.exports = { createProxy };

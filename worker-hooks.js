// No Kit Proxy hooks inside web workers: what client/client.js does for a page, for a worker.
//
// A worker has its own fetch, XMLHttpRequest, WebSocket, importScripts..., which the
// page's hooks can't reach. The server puts this at the start of every worker script it
// serves, and client.js at the start of blob:/data: workers a page builds itself.
//
// The server joins this file into one line, so a worker's own line numbers don't move.
// So: every statement ends with ";", and comments only go on lines of their own.
// The server fills in the proxy prefix (P below).
//
// PAGE: the real address of the page that started the worker (only needed for blob: workers).
(function __nkWorkerHooks(PAGE) {
  'use strict';
  if (typeof WorkerGlobalScope === 'undefined' || !(self instanceof WorkerGlobalScope) || self.__nkWorkerHooked) return;
  Object.defineProperty(self, '__nkWorkerHooked', { value: true });
  var P = "__NK_PREFIX__";
  var ORIGIN = self.location.origin;
  if (!/^https?:/.test(ORIGIN)) return;
  var SKIP = /^(?:javascript|data|blob|about|mailto|tel|sms):/i;
  var USE_STRICT = /^(?:﻿)?(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*(['"])use strict\1[ \t]*;?/;
  function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  var PROXY_RE = new RegExp('^' + escRe(P) + '(https?)/([^/?#]+)(.*)$');
  function ours(path) { return path.indexOf(P) === 0; }
  function fromProxy(path) {
    var m = PROXY_RE.exec(path);
    if (!m) return null;
    var rest = m[3];
    if (rest.charAt(0) !== '/') rest = '/' + rest;
    try { return new URL(m[1] + '://' + m[2] + rest); } catch (e) { return null; }
  }
  var own = self.location.protocol === 'blob:' ? null : fromProxy(self.location.pathname + self.location.search);
  var real = own;
  if (!real && PAGE) { try { real = new URL(PAGE); } catch (e) { real = null; } }
  if (!real) return;
  var SITE = real.origin;
  var PREFIX = P + real.protocol.slice(0, -1) + '/' + real.host;
  var BASE = own ? self.location.href : real.href;
  var UPGRADE = real.protocol === 'https:';

  // Full addresses: a blob: worker can't resolve a path against its own address.
  function proxify(value) {
    if (value == null) return value;
    var s = String(value).trim();
    if (!s || SKIP.test(s)) return value;
    var u;
    try { u = new URL(s, BASE); } catch (e) { return value; }
    if (u.origin === ORIGIN) return ours(u.pathname) ? u.href : ORIGIN + PREFIX + u.pathname + u.search + u.hash;
    if (u.protocol === 'http:' && UPGRADE) u.protocol = 'https:';
    if (u.protocol === 'http:' || u.protocol === 'https:') return ORIGIN + P + u.protocol.slice(0, -1) + '/' + u.host + u.pathname + u.search + u.hash;
    return value;
  }

  var OUR_HOST = ORIGIN.replace(/^https?:\/\//, '');
  function wsProxify(value) {
    var u;
    try { u = new URL(String(value), BASE); } catch (e) { return value; }
    if (u.host === OUR_HOST) {
      if (ours(u.pathname)) return value;
      u = new URL(u.pathname + u.search, SITE);
    }
    var secure = u.protocol === 'wss:' || u.protocol === 'https:' || UPGRADE;
    var search = u.search + (u.search ? '&' : '?') + '__nk_origin=' + encodeURIComponent(SITE);
    return (ORIGIN.indexOf('https:') === 0 ? 'wss://' : 'ws://') + OUR_HOST + P + (secure ? 'https' : 'http') + '/' + u.host + u.pathname + search;
  }

  var SELF = '(' + __nkWorkerHooks.toString() + ')';
  var built = new Map();
  function workerUrl(url) {
    var s = String(url);
    if (!/^(?:blob|data):/i.test(s)) return proxify(url);
    if (built.has(s)) return built.get(s);
    var code;
    try {
      var x = new XMLHttpRequest();
      x.open('GET', s, false);
      x.send();
      code = x.responseText;
    } catch (e) { return url; }
    var m = USE_STRICT.exec(code);
    var at = m ? m[0].length : 0;
    var prelude = ';' + SELF + '(' + JSON.stringify(real.href) + ');';
    var out = URL.createObjectURL(new Blob([code.slice(0, at) + prelude + code.slice(at)], { type: 'text/javascript' }));
    built.set(s, out);
    return out;
  }

  function wrapCtor(name, map) {
    var Orig = self[name];
    if (!Orig) return;
    self[name] = new Proxy(Orig, {
      construct: function (T, args) {
        args = Array.prototype.slice.call(args);
        if (args.length) args[0] = map(args[0]);
        return Reflect.construct(T, args);
      }
    });
  }

  var oFetch = self.fetch;
  if (oFetch) {
    self.fetch = function (input, init) {
      try {
        if (typeof Request !== 'undefined' && input instanceof Request) {
          var p = proxify(input.url);
          if (p !== input.url) {
            if (input.body && !(init && 'body' in init)) {
              var req = input;
              return req.clone().arrayBuffer().then(function (buf) {
                return oFetch.call(self, new Request(p, {
                  method: req.method, headers: req.headers, body: buf, credentials: req.credentials, mode: req.mode,
                  cache: req.cache, redirect: req.redirect, referrerPolicy: req.referrerPolicy, integrity: req.integrity,
                  keepalive: req.keepalive && buf.byteLength < 65536, signal: req.signal
                }), init);
              });
            }
            input = new Request(p, input);
          }
        } else {
          input = proxify(input);
        }
        if (init && typeof ReadableStream !== 'undefined' && init.body instanceof ReadableStream) {
          var opts = Object.assign({}, init);
          delete opts.duplex;
          return new Response(init.body).arrayBuffer().then(function (buf) {
            opts.body = buf;
            return oFetch.call(self, input, opts);
          });
        }
      } catch (e) {}
      return oFetch.call(self, input, init);
    };
  }

  if (typeof XMLHttpRequest !== 'undefined') {
    var oOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      var args = Array.prototype.slice.call(arguments);
      args[1] = proxify(url);
      return oOpen.apply(this, args);
    };
  }

  if (typeof self.importScripts === 'function') {
    var oImport = self.importScripts;
    self.importScripts = function () {
      return oImport.apply(self, Array.prototype.map.call(arguments, proxify));
    };
  }

  wrapCtor('WebSocket', wsProxify);
  wrapCtor('EventSource', proxify);
  wrapCtor('Worker', workerUrl);
  wrapCtor('SharedWorker', workerUrl);
})

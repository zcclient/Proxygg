// No Kit Proxy page hooks. Injected at the top of every proxied HTML page.
//
// The page's JavaScript is NOT rewritten (that's what makes other proxies slow).
// Instead:
//  1. (realPath mode) The address is switched to the site's real path (e.g. /nodejs/node),
//     so the site's own routing code sees what it expects in location.pathname.
//  2. An injected <base> tag keeps relative URLs pointing into the proxy.
//  3. Network APIs (fetch, XHR, WebSocket...) and URL setters are wrapped so
//     absolute and root-relative URLs go through the proxy too.
//
// The server fills in the CFG and WORKER_HOOKS placeholders below before serving this file.
(function () {
  'use strict';
  if (window.__nkHooked) return;
  Object.defineProperty(window, '__nkHooked', { value: true });

  var CFG = "__NK_CONFIG__";
  var P = CFG.prefix;                 // e.g. "/p/"
  var JAR = CFG.jar;                  // cookie jar prefix, e.g. "nk~"
  var LAST = CFG.last;                // cookie remembering the current site, e.g. "__nk_last"
  var REAL_PATH = !!CFG.realPath;

  var ORIGIN = location.origin;
  var SKIP = /^(?:javascript|data|blob|about|mailto|tel|sms):/i;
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

  var baseEl = document.getElementById('__nk_base');
  var start = fromProxy(location.pathname + location.search + location.hash);
  if (!start && baseEl) start = fromProxy(baseEl.getAttribute('href') || '');
  if (!start) return;
  var SITE = start.origin;                 // e.g. https://github.com
  var HOST = start.hostname;
  var PREFIX = P + start.protocol.slice(0, -1) + '/' + start.host;
  var pageBase = false;

  function guard(fn) { try { fn(); } catch (e) {} }

  // The real URL of this page, as the site sees it.
  function realHref() {
    if (!REAL_PATH) { var r = fromProxy(location.pathname + location.search + location.hash); if (r) return r.href; }
    return SITE + location.pathname + location.search + location.hash;
  }
  window.__nkRealUrl = realHref;

  function syncBase() {
    if (baseEl && !pageBase && REAL_PATH) baseEl.setAttribute('href', PREFIX + location.pathname + location.search);
  }
  // Called (via an inline script) when the page has its own <base href>.
  window.__nkSetBase = function (proxied) {
    pageBase = true;
    if (baseEl) baseEl.setAttribute('href', proxied);
  };

  function toProxy(u) { return P + u.protocol.slice(0, -1) + '/' + u.host + u.pathname + u.search + u.hash; }

  // An https site never loads http:// subresources; sites sometimes build http:// URLs
  // from location.protocol (http when the proxy runs locally), so upgrade those.
  var UPGRADE = start.protocol === 'https:';

  function proxify(value, subresource) {
    if (value == null) return value;
    var s = String(value).trim();
    if (!s || s.charAt(0) === '#' || SKIP.test(s)) return value;
    var u;
    try { u = new URL(s, document.baseURI); } catch (e) { return value; }
    if (u.origin === ORIGIN) {
      if (ours(u.pathname)) return value;
      return PREFIX + u.pathname + u.search + u.hash;
    }
    if (u.protocol === 'http:' && subresource && UPGRADE) u.protocol = 'https:';
    if (u.protocol === 'http:' || u.protocol === 'https:') return toProxy(u);
    return value;
  }
  function sub(value) { return proxify(value, true); }
  window.__nkProxify = proxify;

  // For history.pushState: keep the address showing the real path (realPath mode),
  // or the proxied one (otherwise).
  function toLocal(value) {
    var u;
    try { u = new URL(String(value), REAL_PATH ? location.href : document.baseURI); } catch (e) { return value; }
    if (!REAL_PATH) {
      if (u.origin === ORIGIN && ours(u.pathname)) return u.href;
      return proxify(u.href);
    }
    if (u.origin === ORIGIN) {
      if (u.pathname.indexOf(PREFIX + '/') === 0) return u.pathname.slice(PREFIX.length) + u.search + u.hash;
      return value;
    }
    if (u.origin === SITE) return u.pathname + u.search + u.hash;
    return value;
  }

  function wsProxify(value) {
    var u;
    try { u = new URL(String(value), document.baseURI); } catch (e) { return value; }
    if (u.host === location.host) {
      if (ours(u.pathname)) return value;
      u = new URL(u.pathname + u.search, SITE);
    }
    var secure = u.protocol === 'wss:' || u.protocol === 'https:' || UPGRADE;
    // Browsers send no Referer with a WebSocket: tell the server which site opened it
    // (sent on as the Origin; the server removes this marker before connecting).
    var search = u.search + (u.search ? '&' : '?') + '__nk_origin=' + encodeURIComponent(SITE);
    return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host +
      P + (secure ? 'https' : 'http') + '/' + u.host + u.pathname + search;
  }

  // ----- switch the address to the real path -----
  if (REAL_PATH) guard(function () {
    history.replaceState(history.state, '', start.pathname + start.search + start.hash);
  });

  // Remember the current site (the server uses it for requests that slipped past the
  // hooks, like root-relative module imports). Only the outermost proxied frame does this.
  guard(function () {
    var outer = true;
    try { outer = window.parent === window || !window.parent.__nkHooked; } catch (e) {}
    var d = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    if (outer && d) d.set.call(document, LAST + '=' + encodeURIComponent(SITE) + '; path=/; samesite=lax');
  });

  function wrapCtor(name, mapUrl) {
    var Orig = window[name];
    if (!Orig) return;
    window[name] = new Proxy(Orig, {
      construct: function (T, args) {
        args = Array.prototype.slice.call(args);
        if (args.length) args[0] = mapUrl(args[0]);
        return Reflect.construct(T, args);
      }
    });
  }

  // ----- network APIs -----
  guard(function () {
    var oFetch = window.fetch;
    var isStream = function (b) { return typeof ReadableStream !== 'undefined' && b instanceof ReadableStream; };
    window.fetch = function (input, init) {
      var self = this;
      try {
        if (input instanceof Request) {
          var p = sub(input.url);
          if (p !== input.url) {
            // Request bodies are streams; Chrome only streams uploads over HTTP/2, so collect first.
            if (input.body && !(init && 'body' in init)) {
              var req = input;
              return req.clone().arrayBuffer().then(function (buf) {
                var copy = new Request(p, {
                  method: req.method, headers: req.headers, body: buf,
                  credentials: req.credentials, mode: req.mode === 'navigate' ? 'same-origin' : req.mode,
                  cache: req.cache, redirect: req.redirect, referrerPolicy: req.referrerPolicy,
                  integrity: req.integrity, keepalive: req.keepalive && buf.byteLength < 65536, signal: req.signal
                });
                return oFetch.call(self, copy, init);
              });
            }
            input = new Request(p, input);
          }
        } else {
          input = sub(input);
        }
        if (init && isStream(init.body)) {
          var opts = Object.assign({}, init);
          delete opts.duplex;
          return new Response(init.body).arrayBuffer().then(function (buf) {
            opts.body = buf;
            return oFetch.call(self, input, opts);
          });
        }
      } catch (e) {}
      return oFetch.call(this, input, init);
    };
  });

  guard(function () {
    var oOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      var args = Array.prototype.slice.call(arguments);
      args[1] = sub(url);
      return oOpen.apply(this, args);
    };
  });

  guard(function () {
    var oBeacon = navigator.sendBeacon;
    if (oBeacon) navigator.sendBeacon = function (url, data) { return oBeacon.call(navigator, sub(url), data); };
  });

  wrapCtor('WebSocket', wsProxify);
  wrapCtor('EventSource', sub);

  // ----- web workers -----
  // Workers loaded from an address get the worker hooks from the server. Ones built from
  // blob:/data: addresses never come from the server, so they're rebuilt here with the
  // hooks in front (same address -> same rebuilt one, so a SharedWorker stays shared).
  var WORKER_HOOKS = "__NK_WORKER_HOOKS__";
  var USE_STRICT_RE = /^(?:﻿)?(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*(['"])use strict\1[ \t]*;?/;
  var builtWorkers = new Map();
  function workerUrl(url) {
    var s = String(url);
    if (!/^(?:blob|data):/i.test(s)) return sub(url);
    if (WORKER_HOOKS.indexOf('__nkWorkerHooks') === -1) return url;
    if (builtWorkers.has(s)) return builtWorkers.get(s);
    var code;
    try {
      var x = new XMLHttpRequest();
      x.open('GET', s, false);
      x.send();
      code = x.responseText;
    } catch (e) { return url; }
    var m = USE_STRICT_RE.exec(code);
    var at = m ? m[0].length : 0;
    var prelude = ';' + WORKER_HOOKS + '(' + JSON.stringify(realHref()) + ');';
    var out = URL.createObjectURL(new Blob([code.slice(0, at) + prelude + code.slice(at)], { type: 'text/javascript' }));
    builtWorkers.set(s, out);
    return out;
  }
  wrapCtor('Worker', workerUrl);
  wrapCtor('SharedWorker', workerUrl);
  guard(function () {
    var W = window.Worklet && Worklet.prototype;
    var oAdd = W && W.addModule;
    if (oAdd) W.addModule = function (url, opts) { return oAdd.call(this, sub(url), opts); };
  });

  // A service worker would sit on the host's origin and intercept everything: refuse.
  guard(function () {
    if (navigator.serviceWorker) {
      navigator.serviceWorker.register = function () { return Promise.reject(new Error('Service workers are disabled in this proxy')); };
    }
  });

  // ----- HTML and CSS that scripts add as text -----
  var ENT = { '&amp;': '&', '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>' };
  function unescapeAttr(s) {
    if (s.indexOf('&') === -1) return s;
    return s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|amp|quot|apos|lt|gt);/gi, function (m, dec, hex) {
      if (dec === undefined && hex === undefined) return ENT[m.toLowerCase()];
      var cp = dec !== undefined ? Number(dec) : parseInt(hex, 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    });
  }
  function escapeAttrValue(s) { return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;'); }

  var CSS_URL_RE = /url\(\s*(["']?)([^"')]*?)\1\s*\)/gi;
  function cssUrls(css) {
    if (typeof css !== 'string' || css.indexOf('url(') === -1) return css;
    return css.replace(CSS_URL_RE, function (m, q, u) {
      var p = sub(u);
      return p === u ? m : 'url("' + p + '")';
    });
  }
  function isWsChar(c) { return c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f'; }
  function srcsetUrls(v) {
    if (typeof v !== 'string') return v;
    var out = [], i = 0, n = v.length;
    while (i < n) {
      while (i < n && (v.charAt(i) === ',' || isWsChar(v.charAt(i)))) i++;
      if (i >= n) break;
      var st = i;
      while (i < n && !isWsChar(v.charAt(i))) i++;
      var url = v.slice(st, i), desc = '';
      if (url.charAt(url.length - 1) === ',') url = url.replace(/,+$/, '');
      else {
        var d = i;
        while (i < n && v.charAt(i) !== ',') i++;
        desc = v.slice(d, i).trim();
        i++;
      }
      var p = sub(url);
      out.push(desc ? p + ' ' + desc : p);
    }
    return out.join(', ');
  }

  var HTML_TAG_RE = /<([a-zA-Z][^\s\/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  var HTML_ATTR_RE = /([^\s"'>\/=]+)(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>"'`=<]+))/g;
  var HTML_MAYBE = /(?:src|href|action|poster|data|background|srcset|srcdoc|style)\s*=|<style/i;
  var HTML_URL_ATTRS = { src: 1, href: 1, action: 1, formaction: 1, poster: 1, background: 1, 'xlink:href': 1 };
  var HTML_NAV_TAGS = { a: 1, area: 1, form: 1, iframe: 1, frame: 1, base: 1 };
  function rewriteHtml(html) {
    if (typeof html !== 'string' || html.indexOf('<') === -1 || !HTML_MAYBE.test(html)) return html;
    try {
      html = html.replace(HTML_TAG_RE, function (tag, name, attrs) {
        if (!attrs) return tag;
        var tagName = name.toLowerCase(), changed = false;
        var out = attrs.replace(HTML_ATTR_RE, function (full, an, eq, dq, sq, uq) {
          var a = an.toLowerCase();
          var v = unescapeAttr(dq !== undefined ? dq : sq !== undefined ? sq : uq), r = v;
          if (HTML_URL_ATTRS[a] || (a === 'data' && tagName === 'object')) {
            r = proxify(v, !HTML_NAV_TAGS[tagName] && a !== 'action' && a !== 'formaction');
          } else if (a === 'srcset' || a === 'imagesrcset') r = srcsetUrls(v);
          else if (a === 'style') r = cssUrls(v);
          else if (a === 'srcdoc' && tagName === 'iframe') r = rewriteHtml(v);
          else if (a === 'integrity') { changed = true; return ''; }
          if (r === v) return full;
          changed = true;
          return an + '="' + escapeAttrValue(r) + '"';
        });
        return changed ? '<' + name + out + '>' : tag;
      });
      if (/<style/i.test(html)) {
        html = html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style)/gi, function (m, open, css, close) { return open + cssUrls(css) + close; });
      }
    } catch (e) {}
    return html;
  }

  guard(function () {
    function hookSetter(C, prop, fix) {
      var d = C && C.prototype && Object.getOwnPropertyDescriptor(C.prototype, prop);
      if (!d || !d.set) return;
      Object.defineProperty(C.prototype, prop, {
        configurable: true, enumerable: d.enumerable, get: d.get,
        set: function (v) { d.set.call(this, fix.call(this, v)); }
      });
    }
    function hookMethod(obj, name, argIndex, fix) {
      var o = obj && obj[name];
      if (typeof o !== 'function') return;
      obj[name] = function () {
        var args = Array.prototype.slice.call(arguments);
        if (args.length > argIndex) args[argIndex] = fix.call(this, args[argIndex], args);
        return o.apply(this, args);
      };
    }
    var htmlFor = function (v) { return this instanceof HTMLStyleElement ? cssUrls(v) : rewriteHtml(v); };
    hookSetter(window.Element, 'innerHTML', htmlFor);
    hookSetter(window.Element, 'outerHTML', rewriteHtml);
    hookSetter(window.ShadowRoot, 'innerHTML', rewriteHtml);
    hookSetter(window.HTMLIFrameElement, 'srcdoc', rewriteHtml);
    hookMethod(window.Element && Element.prototype, 'insertAdjacentHTML', 1, rewriteHtml);
    hookMethod(window.Element && Element.prototype, 'setHTMLUnsafe', 0, rewriteHtml);
    hookMethod(window.ShadowRoot && ShadowRoot.prototype, 'setHTMLUnsafe', 0, rewriteHtml);
    hookMethod(window.Range && Range.prototype, 'createContextualFragment', 0, rewriteHtml);
    hookMethod(window.DOMParser && DOMParser.prototype, 'parseFromString', 0, function (v, args) {
      return String(args[1]).toLowerCase() === 'text/html' ? rewriteHtml(v) : v;
    });
    ['write', 'writeln'].forEach(function (m) {
      var o = Document.prototype[m];
      if (typeof o !== 'function') return;
      Document.prototype[m] = function () {
        return o.apply(this, Array.prototype.map.call(arguments, rewriteHtml));
      };
    });
    hookSetter(window.Node, 'textContent', function (v) { return this instanceof HTMLStyleElement ? cssUrls(v) : v; });
    var styleText = function (parent, node) {
      if (parent instanceof HTMLStyleElement && node && node.nodeType === 3 && node.data.indexOf('url(') !== -1) {
        var fixed = cssUrls(node.data);
        if (fixed !== node.data) node.data = fixed;
      }
    };
    ['appendChild', 'insertBefore', 'replaceChild'].forEach(function (m) {
      var o = Node.prototype[m];
      if (typeof o !== 'function') return;
      Node.prototype[m] = function (node) {
        if (this instanceof HTMLStyleElement) styleText(this, node);
        return o.apply(this, arguments);
      };
    });
    ['append', 'prepend'].forEach(function (m) {
      var o = Element.prototype[m];
      if (typeof o !== 'function') return;
      Element.prototype[m] = function () {
        if (!(this instanceof HTMLStyleElement)) return o.apply(this, arguments);
        var self = this;
        return o.apply(this, Array.prototype.map.call(arguments, function (a) {
          if (typeof a === 'string') return cssUrls(a);
          styleText(self, a);
          return a;
        }));
      };
    });
    var SS = window.CSSStyleSheet && CSSStyleSheet.prototype;
    hookMethod(SS, 'insertRule', 0, cssUrls);
    hookMethod(SS, 'replace', 0, cssUrls);
    hookMethod(SS, 'replaceSync', 0, cssUrls);
    var styleProto = Object.getPrototypeOf(document.documentElement.style);
    hookMethod(styleProto, 'setProperty', 1, cssUrls);
    ['cssText', 'background', 'backgroundImage', 'borderImage', 'borderImageSource', 'listStyleImage', 'maskImage', 'content', 'cursor'].forEach(function (p) {
      var owner = styleProto;
      while (owner && !Object.getOwnPropertyDescriptor(owner, p)) owner = Object.getPrototypeOf(owner);
      var d = owner && Object.getOwnPropertyDescriptor(owner, p);
      if (!d || !d.set) return;
      Object.defineProperty(owner, p, {
        configurable: true, enumerable: d.enumerable, get: d.get,
        set: function (v) { d.set.call(this, cssUrls(v)); }
      });
    });
    hookSetter(window.HTMLImageElement, 'srcset', srcsetUrls);
    hookSetter(window.HTMLSourceElement, 'srcset', srcsetUrls);
    if (window.FontFace) {
      var OrigFontFace = window.FontFace;
      window.FontFace = new Proxy(OrigFontFace, {
        construct: function (T, args) {
          args = Array.prototype.slice.call(args);
          if (typeof args[1] === 'string') args[1] = cssUrls(args[1]);
          return Reflect.construct(T, args);
        }
      });
    }
  });
  wrapCtor('Audio', sub);

  // ----- elements created or changed by scripts -----
  guard(function () {
    var props = [
      ['HTMLAnchorElement', 'href'], ['HTMLAreaElement', 'href'], ['HTMLLinkElement', 'href'],
      ['HTMLImageElement', 'src'], ['HTMLScriptElement', 'src'], ['HTMLIFrameElement', 'src'],
      ['HTMLMediaElement', 'src'], ['HTMLSourceElement', 'src'], ['HTMLTrackElement', 'src'],
      ['HTMLEmbedElement', 'src'], ['HTMLObjectElement', 'data'], ['HTMLFormElement', 'action'],
      ['HTMLInputElement', 'formAction'], ['HTMLButtonElement', 'formAction'], ['HTMLVideoElement', 'poster']
    ];
    // Links, forms and frames navigate; everything else loads a file (upgraded to https).
    var NAV = { HTMLAnchorElement: 1, HTMLAreaElement: 1, HTMLIFrameElement: 1, HTMLFormElement: 1, HTMLInputElement: 1, HTMLButtonElement: 1 };
    // hCaptcha tells its frame the page's hostname, which here is the proxy's own;
    // a site's captcha key only works for the real one.
    function captchaFrame(v) {
      var s = String(v);
      if (s.indexOf('#') === -1 || !/hcaptcha\.com\//i.test(s)) return v;
      return s.replace(/([#&]host=)([^&]*)/, function (m, key, h) {
        var cur = decodeURIComponent(h);
        return cur === location.hostname || cur === location.host ? key + encodeURIComponent(HOST) : m;
      });
    }
    // A form's action as the page expects to see it (its real address), while the
    // attribute itself stays proxied.
    function pageFacing(abs) {
      if (typeof abs !== 'string' || abs.indexOf(ORIGIN + P) !== 0) return abs;
      var r = fromProxy(abs.slice(ORIGIN.length));
      if (!r) return abs;
      if (!REAL_PATH) return r.href;
      return r.origin === SITE ? ORIGIN + r.pathname + r.search + r.hash : r.href;
    }
    var PAGE_FACING = { action: 1, formAction: 1 };
    props.forEach(function (pair) {
      var C = window[pair[0]];
      if (!C) return;
      var d = Object.getOwnPropertyDescriptor(C.prototype, pair[1]);
      if (!d || !d.set) return;
      var file = !NAV[pair[0]];
      var frame = pair[0] === 'HTMLIFrameElement';
      var get = PAGE_FACING[pair[1]] && d.get ? function () { return pageFacing(d.get.call(this)); } : d.get;
      Object.defineProperty(C.prototype, pair[1], {
        configurable: true, enumerable: d.enumerable, get: get,
        set: function (v) { d.set.call(this, proxify(frame ? captchaFrame(v) : v, file)); }
      });
    });

    function isNavElement(el) {
      return el.localName === 'a' || el instanceof HTMLAreaElement || el instanceof HTMLIFrameElement ||
        el instanceof HTMLFormElement || el instanceof HTMLInputElement || el instanceof HTMLButtonElement ||
        (typeof HTMLFrameElement !== 'undefined' && el instanceof HTMLFrameElement);
    }
    var URL_ATTRS = { src: 1, href: 1, action: 1, formaction: 1, poster: 1 };
    var oSetAttr = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      var n = String(name).toLowerCase();
      if (this === baseEl) return oSetAttr.call(this, name, value);
      if (URL_ATTRS[n] || (n === 'data' && this instanceof HTMLObjectElement)) {
        if (n === 'src' && this instanceof HTMLIFrameElement) value = captchaFrame(value);
        value = proxify(value, n !== 'action' && n !== 'formaction' && !isNavElement(this));
      } else if (n === 'integrity') return;
      else if (n === 'srcset' || n === 'imagesrcset') value = srcsetUrls(value);
      else if (n === 'style') value = cssUrls(value);
      else if (n === 'srcdoc' && this instanceof HTMLIFrameElement) value = rewriteHtml(value);
      return oSetAttr.call(this, name, value);
    };
  });

  // ----- cookies: stored as "<jar><domain>~<name>" so each site only sees its own -----
  function cookieMatches(key) {
    if (key.charAt(0) === '.') { var d = key.slice(1); return HOST === d || HOST.slice(-d.length - 1) === '.' + d; }
    return HOST === key;
  }
  guard(function () {
    var d = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    if (!d) return;
    Object.defineProperty(Document.prototype, 'cookie', {
      configurable: true, enumerable: true,
      get: function () {
        var out = [];
        d.get.call(this).split(/;\s*/).forEach(function (c) {
          if (c.indexOf(JAR) !== 0) return;
          var i = c.indexOf('~', JAR.length);
          if (i !== -1 && cookieMatches(c.slice(JAR.length, i))) out.push(c.slice(i + 1));
        });
        return out.join('; ');
      },
      set: function (v) {
        var parts = String(v).split(';');
        var key = HOST;
        var attrs = ['path=/'];
        for (var i = 1; i < parts.length; i++) {
          var p = parts[i].trim();
          if (!p) continue;
          var k = p.split('=')[0].trim().toLowerCase();
          if (k === 'path') continue;
          if (k === 'domain') {
            var dom = p.slice(p.indexOf('=') + 1).trim().replace(/^\./, '').toLowerCase();
            if (!dom) continue;
            if (HOST !== dom && HOST.slice(-dom.length - 1) !== '.' + dom) return;
            key = '.' + dom;
            continue;
          }
          attrs.push(p);
        }
        d.set.call(this, JAR + key + '~' + parts[0].trim() + '; ' + attrs.join('; '));
      }
    });
  });

  // ----- navigation -----
  guard(function () {
    ['pushState', 'replaceState'].forEach(function (m) {
      var orig = history[m];
      history[m] = function (state, title, url) {
        var res = url == null ? orig.call(this, state, title) : orig.call(this, state, title, toLocal(url));
        syncBase();
        return res;
      };
    });
  });

  guard(function () {
    var oWinOpen = window.open;
    window.open = function (url, target, features) {
      if (url != null && String(url) !== '') return oWinOpen.call(window, proxify(url), target, features);
      return oWinOpen.apply(window, arguments);
    };
  });

  // Page navigations (location.href = ..., location.assign ...) that would leave the proxy.
  if (window.navigation) {
    navigation.addEventListener('navigate', function (e) {
      if (e.hashChange || e.downloadRequest || e.destination.sameDocument) return;
      var d;
      try { d = new URL(e.destination.url); } catch (err) { return; }
      var leaving = !(d.origin === ORIGIN && ours(d.pathname)) && (d.protocol === 'http:' || d.protocol === 'https:');
      if (leaving && e.cancelable && !e.formData) {
        var p = proxify(d.href);
        if (p !== d.href) {
          e.preventDefault();
          if (e.navigationType === 'replace') location.replace(p); else location.assign(p);
        }
      }
    });
  }

  addEventListener('popstate', syncBase);
})();

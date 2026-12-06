'use strict';
// URL mapping + streaming HTML/CSS rewriting.
//
// Proxied URLs look like:  <prefix>https/example.com/path?query   (prefix defaults to "/p/")
// Because the real path is kept as-is, relative URLs ("img.png", "../a.css")
// already resolve correctly in the browser. Only absolute and root-relative URLs
// need rewriting, which keeps rewriting cheap. Page JavaScript is never rewritten;
// the injected client script (client/client.js) hooks the browser APIs instead.

const SKIP = /^(?:javascript|data|blob|about|mailto|tel|sms|intent|chrome|file):/i;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const ENTITIES = { '&amp;': '&', '&quot;': '"', '&apos;': "'", '&#39;': "'", '&#x27;': "'", '&#47;': '/', '&#x2f;': '/', '&lt;': '<', '&gt;': '>' };
function decodeEntities(s) {
  if (s.indexOf('&') === -1) return s;
  return s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|amp|quot|apos|lt|gt);/gi, (m, dec, hex) => {
    if (dec === undefined && hex === undefined) return ENTITIES[m.toLowerCase()];
    const cp = dec !== undefined ? Number(dec) : parseInt(hex, 16);
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  });
}
function escapeAttr(s) {
  if (s.indexOf('&') === -1 && s.indexOf('"') === -1) return s;
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

// Exactly the characters JavaScript's \s matches.
function isWs(c) {
  if (c < 128) return c === 32 || (c >= 9 && c <= 13);
  return c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 ||
    c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
}

function makeRewrite(PREFIX) {
  const PROXY_RE = new RegExp('^' + escapeRe(PREFIX) + '(https?)/([^/?#]+)(.*)$');

  function toProxyPath(u) {
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return PREFIX + u.protocol.slice(0, -1) + '/' + u.host + u.pathname + u.search + u.hash;
  }

  function fromProxyPath(path) {
    const m = PROXY_RE.exec(path);
    if (!m) return null;
    let rest = m[3];
    if (!rest || rest[0] !== '/') rest = '/' + rest;
    try { return new URL(m[1] + '://' + m[2] + rest); } catch { return null; }
  }

  function proxifyUrl(value, base) {
    const v = value.trim();
    if (!v || v[0] === '#' || SKIP.test(v)) return null;
    let u;
    try { u = new URL(v, base); } catch { return null; }
    return toProxyPath(u);
  }

  // ---------- CSS ----------
  const CSS_URL = /url\(\s*(["']?)([^"')]*?)\1\s*\)/gi;
  const CSS_IMPORT = /@import\s+(["'])([^"']+)\1/gi;
  const IMAGE_SET = /(?:-webkit-)?image-set\(/gi;

  // image-set("a.png" 1x, "b.png" 2x) may give images as plain strings instead of url().
  function rewriteImageSet(css, base) {
    let out = '';
    let last = 0;
    let m;
    IMAGE_SET.lastIndex = 0;
    while ((m = IMAGE_SET.exec(css))) {
      let i = m.index + m[0].length;
      out += css.slice(last, i);
      let seg = i;
      let depth = 1;
      let choiceStart = true;
      while (i < css.length && depth > 0) {
        const c = css.charCodeAt(i);
        if (c === 34 || c === 39) {
          const close = css.indexOf(css[i], i + 1);
          if (close === -1) { i = css.length; break; }
          if (depth === 1 && choiceStart) {
            const p = proxifyUrl(css.slice(i + 1, close), base);
            if (p) { out += css.slice(seg, i) + `"${p}"`; seg = close + 1; }
          }
          choiceStart = false;
          i = close + 1;
          continue;
        }
        if (c === 40) depth++;
        else if (c === 41) depth--;
        else if (c === 44 && depth === 1) { choiceStart = true; i++; continue; }
        if (!isWs(c)) choiceStart = false;
        i++;
      }
      out += css.slice(seg, i);
      last = i;
      IMAGE_SET.lastIndex = i;
    }
    return out + css.slice(last);
  }

  function rewriteCss(css, base) {
    const imageSet = css.indexOf('image-set(') !== -1;
    if (css.indexOf('url(') === -1 && css.indexOf('@import') === -1 && !imageSet) return css;
    if (imageSet) css = rewriteImageSet(css, base);
    return css
      .replace(CSS_URL, (m, q, u) => {
        const p = proxifyUrl(u, base);
        return p ? `url("${p}")` : m;
      })
      .replace(CSS_IMPORT, (m, q, u) => {
        const p = proxifyUrl(u, base);
        return p ? `@import "${p}"` : m;
      });
  }

  // ---------- srcset ----------
  function rewriteSrcset(v, base) {
    const out = [];
    const n = v.length;
    let i = 0;
    while (i < n) {
      while (i < n && (v.charCodeAt(i) === 44 || isWs(v.charCodeAt(i)))) i++;
      if (i >= n) break;
      const start = i;
      while (i < n && !isWs(v.charCodeAt(i))) i++;
      let url = v.slice(start, i);
      let desc = '';
      if (url.endsWith(',')) {
        url = url.replace(/,+$/, '');
      } else {
        const d = i;
        while (i < n && v[i] !== ',') i++;
        desc = v.slice(d, i).trim();
        i++;
      }
      const p = proxifyUrl(url, base) || url;
      out.push(desc ? p + ' ' + desc : p);
    }
    return out.join(', ');
  }

  // <script type="importmap">: mapped addresses must point into the proxy, and keys that
  // are addresses are also added in proxied form (modules import from proxied addresses).
  const IS_ADDRESS = /^(?:[a-z][a-z0-9+.-]*:|\/|\.\.?\/)/i;
  function rewriteImportMap(text, base) {
    let map;
    try { map = JSON.parse(text); } catch { return text; }
    if (!map || typeof map !== 'object' || Array.isArray(map)) return text;
    const fix = (specs) => {
      if (!specs || typeof specs !== 'object') return specs;
      const out = {};
      for (const [k, v] of Object.entries(specs)) {
        const val = typeof v === 'string' ? (proxifyUrl(v, base) || v) : v;
        out[k] = val;
        const pk = IS_ADDRESS.test(k) && proxifyUrl(k, base);
        if (pk && !(pk in specs)) out[pk] = val;
      }
      return out;
    };
    if (map.imports) map.imports = fix(map.imports);
    if (map.scopes && typeof map.scopes === 'object') {
      const scopes = {};
      for (const [k, v] of Object.entries(map.scopes)) {
        scopes[k] = fix(v);
        const pk = proxifyUrl(k, base);
        if (pk && !(pk in map.scopes)) scopes[pk] = scopes[k];
      }
      map.scopes = scopes;
    }
    delete map.integrity;
    return JSON.stringify(map).replace(/</g, '\\u003c');
  }

  function rewriteRefresh(content, base) {
    const m = /^(\s*[\d.]*\s*[;,]\s*(?:url\s*=\s*)?)(['"]?)(.*?)\2\s*$/i.exec(content);
    if (!m) return undefined;
    const p = proxifyUrl(m[3], base);
    return p ? m[1] + p : undefined;
  }

  // ---------- HTML (streaming) ----------
  const ATTR_RE = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/g;
  const SCRIPT_END = /<\/script/gi;
  const STYLE_END = /<\/style/gi;
  const URL_ATTRS = new Set(['src', 'href', 'action', 'formaction', 'poster', 'background', 'manifest', 'xlink:href', 'longdesc']);
  const MAYBE_REWRITE = /(?:href|src|action|poster|background|manifest|longdesc|data|srcset|srcdoc|style|target|content)\s*=|integrity|ping/i;
  const MAX_PENDING = 512 * 1024;

  const TAG_SKIP = /[^"'>]*/y;
  const isSpace = (c) => c === 32 || c === 10 || c === 9 || c === 13;
  const isTagStart = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 47 || c === 63;
  // Where the tag starting at s[i] ends ('>'), or -1 if it isn't complete yet.
  function findTagEnd(s, i) {
    let j = i + 1;
    for (;;) {
      TAG_SKIP.lastIndex = j;
      TAG_SKIP.test(s);
      j = TAG_SKIP.lastIndex;
      if (j >= s.length) return -1;
      const c = s.charCodeAt(j);
      if (c === 62) return j;
      let k = j - 1;
      while (k > i && isSpace(s.charCodeAt(k))) k--;
      if (k > i && s.charCodeAt(k) === 61) {
        const close = s.indexOf(s[j], j + 1);
        if (close === -1) return -1;
        j = close + 1;
      } else {
        j++;
      }
    }
  }

  class HtmlRewriter {
    // inject: HTML put right after <head> (or before the first real tag).
    constructor(pageUrl, inject) {
      this.base = pageUrl;
      this.inject = inject;
      this.injected = false;
      this.buf = '';
      this.raw = null; // 'script' | 'style' | 'importmap' while inside those elements
      this.rawFrom = 0;
    }

    push(chunk) {
      this.buf += chunk;
      return this.process(false);
    }

    end() {
      return this.process(true);
    }

    process(final) {
      const s = this.buf;
      let out = '';
      let i = 0;

      while (i < s.length) {
        if (this.raw) {
          const re = this.raw === 'style' ? STYLE_END : SCRIPT_END;
          re.lastIndex = Math.max(i, this.rawFrom);
          this.rawFrom = 0;
          const mm = re.exec(s);
          if (!mm) {
            if (this.raw === 'script') {
              const keep = Math.max(i, s.length - 9);
              out += s.slice(i, keep);
              i = keep;
            } else {
              this.rawFrom = Math.max(0, s.length - i - 8);
            }
            break;
          }
          out += this.rawText(s.slice(i, mm.index));
          i = mm.index;
          this.raw = null;
          continue;
        }

        const lt = s.indexOf('<', i);
        if (lt === -1) { out += s.slice(i); i = s.length; break; }
        out += s.slice(i, lt);
        i = lt;
        if (i + 1 >= s.length) break;

        const n1 = s[i + 1];
        if (n1 === '!') {
          if (s.length - i < 4) break;
          if (s.startsWith('<!--', i)) {
            const e = s.indexOf('-->', i + 4);
            if (e === -1) break;
            out += s.slice(i, e + 3);
            i = e + 3;
            continue;
          }
        } else if (!isTagStart(n1.charCodeAt(0))) {
          out += '<';
          i++;
          continue;
        }

        const end = findTagEnd(s, i);
        if (end === -1) break;
        out += this.rewriteTag(s.slice(i, end + 1));
        i = end + 1;
      }

      let rest = s.slice(i);
      if (final || rest.length > MAX_PENDING) {
        out += this.rawText(rest);
        rest = '';
        this.rawFrom = 0;
      }
      if (final && !this.injected) { out = this.inject + out; this.injected = true; }
      this.buf = rest;
      return out;
    }

    rawText(text) {
      if (this.raw === 'style') return rewriteCss(text, this.base);
      if (this.raw === 'importmap') return rewriteImportMap(text, this.base);
      return text;
    }

    rewriteTag(tag) {
      const c = tag[1];
      if (c === '/' || c === '!' || c === '?') return tag;
      const m = /^<([a-zA-Z][^\s\/>]*)/.exec(tag);
      if (!m) return tag;

      const name = m[1].toLowerCase();
      const selfClose = tag.endsWith('/>');
      const attrs = tag.slice(m[0].length, selfClose ? -2 : -1);
      if ((name === 'script' || name === 'style') && !selfClose) {
        this.raw = name === 'script' && /\btype\s*=\s*["']?\s*importmap\b/i.test(attrs) ? 'importmap' : name;
      }

      // The page's own <base href>: our injected <base> comes first (and wins),
      // so hand the page's value to the client script instead.
      if (name === 'base') {
        const hm = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
        if (hm) {
          let script = '';
          try {
            const u = new URL(decodeEntities(hm[1] ?? hm[2] ?? hm[3]), this.base);
            this.base = u.href;
            const p = toProxyPath(u);
            if (p) script = `<script>window.__nkSetBase&&__nkSetBase(${JSON.stringify(p).replace(/</g, '\\u003c')})</script>`;
          } catch {}
          const rest = attrs.replace(hm[0], '');
          return this.withInject(name, script + (/\btarget\s*=/i.test(rest) ? `<base${rest}>` : ''));
        }
      }

      if (name === 'meta') {
        const lower = attrs.toLowerCase();
        if (/http-equiv\s*=\s*["']?content-security-policy/.test(lower) || /name\s*=\s*["']?referrer/.test(lower)) {
          return '';
        }
      }

      if (!MAYBE_REWRITE.test(attrs)) return this.withInject(name, tag);

      let changed = false;
      const newAttrs = attrs.replace(ATTR_RE, (full, an, dq, sq, uq) => {
        const val = dq !== undefined ? dq : sq !== undefined ? sq : uq;
        const a = an.toLowerCase();
        if (a === 'integrity' || a === 'ping') { changed = true; return ''; }
        if (val === undefined) return full;
        const res = this.rewriteAttr(name, a, decodeEntities(val), attrs);
        if (res === undefined) return full;
        changed = true;
        return `${an}="${escapeAttr(res)}"`;
      });

      return this.withInject(name, changed ? `<${m[1]}${newAttrs}${selfClose ? '/>' : '>'}` : tag);
    }

    withInject(name, result) {
      if (this.injected || name === 'html') return result;
      this.injected = true;
      return name === 'head' ? result + this.inject : this.inject + result;
    }

    rewriteAttr(tagName, attr, val, rawAttrs) {
      if (URL_ATTRS.has(attr) || (attr === 'data' && tagName === 'object')) {
        return proxifyUrl(val, this.base) || undefined;
      }
      if (attr === 'srcset' || attr === 'imagesrcset') return rewriteSrcset(val, this.base);
      if (attr === 'style') {
        return val.indexOf('url(') === -1 && val.indexOf('image-set(') === -1 ? undefined : rewriteCss(val, this.base);
      }
      if (attr === 'srcdoc' && tagName === 'iframe') {
        const rw = new HtmlRewriter(this.base, '');
        const out = rw.push(val) + rw.end();
        return out === val ? undefined : out;
      }
      if (attr === 'target') return /^\s*_(top|parent)\s*$/i.test(val) ? '_self' : undefined;
      if (attr === 'content' && tagName === 'meta' && /http-equiv\s*=\s*["']?refresh/i.test(rawAttrs)) {
        return rewriteRefresh(val, this.base);
      }
      return undefined;
    }
  }

  return { toProxyPath, fromProxyPath, proxifyUrl, rewriteCss, rewriteRefresh, HtmlRewriter };
}

module.exports = { makeRewrite, escapeAttr };

'use strict';
// Networking helpers: keep-alive agents, a small DNS cache, and blocking of
// private/internal addresses so the proxy can't be used to reach the host's own
// network (or cloud metadata endpoints) when it's deployed publicly.

const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');

const agentOptions = { keepAlive: true, keepAliveMsecs: 30000, maxSockets: 512, maxFreeSockets: 256, scheduling: 'lifo' };
const httpAgent = new http.Agent(agentOptions);
const httpsAgent = new https.Agent({ ...agentOptions, maxCachedSessions: 1000 });

function isPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 198 && (b === 18 || b === 19));
  }
  const g = ipv6Groups(ip);
  if (!g) return true; // unreadable: don't connect to it
  const v4 = (hi, lo) => isPrivate(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  const zeros = (from, to) => g.slice(from, to).every((x) => x === 0);
  if (zeros(0, 5) && g[5] === 0xffff) return v4(g[6], g[7]);                    // ::ffff:a.b.c.d
  if (zeros(0, 6)) return v4(g[6], g[7]);                                      // ::a.b.c.d, ::, ::1
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return v4(g[6], g[7]);  // NAT64
  if (g[0] === 0x2002) return v4(g[1], g[2]);                                  // 6to4
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true;
  if (g[0] === 0x2001 && g[1] === 0) return true;                              // Teredo
  if (g[0] === 0x100 && zeros(1, 4)) return true;
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 ||
    (g[0] & 0xffc0) === 0xfec0 || (g[0] & 0xff00) === 0xff00;
}

function ipv6Groups(ip) {
  let s = String(ip).toLowerCase().replace(/%.*$/, '');
  const m4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (m4) {
    const b = m4.slice(1).map(Number);
    if (b.some((x) => x > 255)) return null;
    s = s.slice(0, m4.index) + ((b[0] << 8) | b[1]).toString(16) + ':' + ((b[2] << 8) | b[3]).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const parts = head.concat(new Array(halves.length === 2 ? missing : 0).fill('0'), tail);
  if (parts.some((p) => !/^[0-9a-f]{1,4}$/.test(p))) return null;
  return parts.map((p) => parseInt(p, 16));
}

function isBlockedHost(host) {
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  return net.isIP(h) !== 0 && isPrivate(h);
}

// dns.lookup with a short cache, refusing names that point at private addresses
// (so a public site can't redirect the proxy into the host's own network).
const DNS_TTL = 60 * 1000;
const dnsCache = new Map();
function blockedError(hostname) {
  const err = new Error(`${hostname} resolves to a private address`);
  err.code = 'ENK_BLOCKED';
  return err;
}
function safeLookup(hostname, options, cb) {
  if (typeof options === 'function') { cb = options; options = {}; }
  options = options || {};
  const reply = (addrs) => {
    let list = options.family ? addrs.filter((a) => a.family === options.family) : addrs;
    if (!list.length) list = addrs;
    if (options.all) cb(null, list);
    else cb(null, list[0].address, list[0].family);
  };
  if (net.isIP(hostname)) {
    if (isPrivate(hostname)) return process.nextTick(cb, blockedError(hostname));
    return process.nextTick(reply, [{ address: hostname, family: net.isIP(hostname) }]);
  }
  const hit = dnsCache.get(hostname);
  if (hit && hit.exp > Date.now()) return process.nextTick(reply, hit.addrs);
  dns.lookup(hostname, { all: true }, (err, addrs) => {
    if (err) return cb(err);
    if (!addrs.length) return cb(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }));
    if (addrs.some((a) => isPrivate(a.address))) return cb(blockedError(hostname));
    if (dnsCache.size > 5000) dnsCache.clear();
    dnsCache.set(hostname, { addrs, exp: Date.now() + DNS_TTL });
    reply(addrs);
  });
}

module.exports = { httpAgent, httpsAgent, safeLookup, isPrivate, isBlockedHost };

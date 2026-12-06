'use strict';

const http = require('http');
// index.js is now at repo root alongside server.js
const { createProxy } = require('./index');

const PORT = process.env.PORT || 3000;

const ALLOWED_ORIGINS = [
  'https://cine-os.netlify.app',
  'http://localhost:3000',
  'http://localhost:5000',
  'http://127.0.0.1:5500',
];

const proxy = createProxy({
  prefix: '/p/',
  realPath: false,
  compress: true,
  timeout: 30000,
  apiTimeout: 300000,
  blockHost: (host) => {
    return /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
  },
});

function setCors(req, res) {
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.includes(origin) || origin.endsWith('.netlify.app')) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,PATCH,OPTIONS,HEAD');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Requested-With');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    setCors(req, res);
    res.writeHead(204);
    res.end();
    return;
  }

  setCors(req, res);

  if (proxy.isProxyRequest(req)) {
    proxy.handleRequest(req, res);
    return;
  }

  if (req.url === '/health' || req.url === '/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', engine: 'no-kit-proxy' }));
    return;
  }

  if (req.url === '/') {
    const host = req.headers.host || 'your-proxy.onrender.com';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html>
<head><title>Cine-OS Proxy</title>
<style>body{background:#0a0a0f;color:#e0eaff;font-family:system-ui;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.box{text-align:center;padding:40px}h1{color:#4fc3f7;font-size:2em;letter-spacing:4px}
p{color:#5a6a8a;margin:8px 0}code{background:rgba(79,195,247,.1);padding:4px 10px;border-radius:6px;color:#4fc3f7}</style>
</head>
<body><div class="box">
<h1>CINE-OS PROXY</h1>
<p>No-Kit Proxy Engine — Running ✅</p>
<p>Paste this URL into CineOS → Cine Browser → ⚙️</p>
<p><code>https://${host}</code></p>
<p style="margin-top:20px;font-size:12px">Test: <code>https://${host}/p/https/example.com/</code></p>
</div></body></html>`);
    return;
  }

  if (proxy.handleFallback(req, res)) return;

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

proxy.attach(server);

server.listen(PORT, () => {
  console.log(`🎬 Cine-OS Proxy running on http://localhost:${PORT}`);
});

/**
 * Cine-OS Proxy Backend
 * Deploy this to Render, Railway, Fly.io, or any long-lived Node.js host.
 * Netlify/Vercel/Cloudflare Workers will NOT work (need persistent connections).
 *
 * After deploying, paste your server URL into CineOS → Cine Browser → ⚙️ PROXY
 */
'use strict';

const http    = require('http');
const path    = require('path');
const fs      = require('fs');
const { createProxy } = require('./no-kit-proxy');

const PORT = process.env.PORT || 3000;

// ── Allowed origins for CORS (add your Netlify domain here) ──
const ALLOWED_ORIGINS = [
  'https://cine-os.netlify.app',    // Update with your actual Netlify URL
  'http://localhost:3000',
  'http://localhost:5000',
  'http://127.0.0.1:5500',
];

// Create the no-kit proxy
const proxy = createProxy({
  prefix: '/p/',
  realPath: false,         // keep /p/... in URL bar so the iframe src stays stable
  compress: true,
  timeout: 30000,
  apiTimeout: 300000,
  // Block localhost / private IP requests for security
  blockHost: (host) => {
    return /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
  },
});

// CORS helper
function setCors(req, res) {
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.includes(origin) || ALLOWED_ORIGINS.some(o => origin.endsWith('.netlify.app'))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  } else {
    // Allow all origins — tighten this in production if needed
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,PATCH,OPTIONS,HEAD');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Requested-With');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
}

const server = http.createServer((req, res) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    setCors(req, res);
    res.writeHead(204);
    res.end();
    return;
  }

  // Add CORS headers to all responses
  setCors(req, res);

  // ── 1. No-Kit Proxy routes (/p/...) ──
  if (proxy.isProxyRequest(req)) {
    proxy.handleRequest(req, res);
    return;
  }

  // ── Health check ──
  if (req.url === '/health' || req.url === '/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', engine: 'no-kit-proxy', version: '1.0.0' }));
    return;
  }

  // ── Root: show info page ──
  if (req.url === '/') {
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
<p>Use this URL in your Cine Browser settings:</p>
<p><code>${req.headers.host ? 'https://' + req.headers.host : '[this server URL]'}</code></p>
<p style="margin-top:20px;font-size:12px">Route traffic through <code>/p/https/example.com/path</code></p>
</div></body></html>`);
    return;
  }

  // ── 3. Fallback for proxied pages that use root-relative paths ──
  if (proxy.handleFallback(req, res)) return;

  // ── 404 ──
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

// ── 2. WebSockets ──
proxy.attach(server);

server.listen(PORT, () => {
  console.log(`🎬 Cine-OS Proxy running on http://localhost:${PORT}`);
  console.log(`   Health: http://localhost:${PORT}/health`);
  console.log(`   Test:   http://localhost:${PORT}/p/https/example.com/`);
});

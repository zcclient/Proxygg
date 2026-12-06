'use strict';
// Standalone runner: `node server.js` (PORT env var, default 8080).
// No UI. Open  http://localhost:8080/?url=example.com  or  http://localhost:8080/p/https/example.com/

const http = require('http');
const { createProxy } = require('./index');

const PORT = Number(process.env.PORT) || 8080;
const proxy = createProxy({ prefix: process.env.PREFIX || '/p/' });

const server = http.createServer({ maxHeaderSize: 256 * 1024 }, (req, res) => {
  if (proxy.isProxyRequest(req)) return proxy.handleRequest(req, res);

  if (req.url === '/' || req.url.startsWith('/?')) {
    const q = new URL(req.url, 'http://x').searchParams.get('url');
    const to = q && proxy.encodeUrl(q);
    if (to) { res.writeHead(302, { location: to }); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end(`No Kit Proxy is running.\nOpen /?url=example.com or ${proxy.prefix}https/example.com/\n`);
  }

  if (proxy.handleFallback(req, res)) return;
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('Not found');
});
proxy.attach(server);

process.on('uncaughtException', (err) => console.error('[no-kit-proxy] unexpected error (still running):', err));
server.listen(PORT, () => console.log(`No Kit Proxy running at http://localhost:${PORT}`));

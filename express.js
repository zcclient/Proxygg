'use strict';
// Adding No Kit Proxy to an existing Express app. (npm install express to run this.)
const http = require('http');
const express = require('express');
const { createProxy } = require('..'); // or require('./no-kit-proxy') once copied into your project

const app = express();
const proxy = createProxy({ prefix: '/p/' });

// 1. FIRST: before body parsers (express.json etc.), helmet, compression and your routes.
app.use(proxy.middleware());

// ...your existing middleware and routes...
app.use(express.json());
app.get('/', (req, res) => res.send(`<form onsubmit="location.href='/go?url='+encodeURIComponent(this.u.value);return false">
  <input name="u" placeholder="example.com"><button>Go</button></form>`));
app.get('/go', (req, res) => res.redirect(proxy.encodeUrl(req.query.url)));

// 2. LAST: after your routes, before your 404 handler.
app.use(proxy.fallbackMiddleware());
app.use((req, res) => res.status(404).send('Not found'));

// 3. WebSockets: attach to the http server (app.listen() returns one too).
const server = http.createServer(app);
proxy.attach(server);
server.listen(8080, () => console.log('http://localhost:8080'));

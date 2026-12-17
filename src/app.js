const http = require('http');
const express = require('express');
const { httpLogger } = require('./logger');
const helmet = require('helmet');
const cors = require('cors');
const { rateLimit } = require('express-rate-limit');
const { createRouter } = require('./routes');
const realtime = require('./realtime');
const { notFoundHandler, errorHandler } = require('./middleware');

function createApp() {
  const app = express();
  app.use(httpLogger);
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(cors());
  app.use(express.json({ limit: '50kb' }));

  app.get('/health', (req, res) => res.json({ ok: true }));
  app.get('/', (req, res) => res.json({ name: 'Dispatch', docs: 'https://github.com/emmanuelwemida-beep/dispatch#readme' }));
  app.use('/api/auth', rateLimit({ windowMs: 15 * 60 * 1000, limit: 50, standardHeaders: 'draft-7', legacyHeaders: false }));
  app.use('/api', createRouter());

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

/** The HTTP server with Socket.IO attached on the same port. */
function createServer() {
  const app = createApp();
  const server = http.createServer(app);
  realtime.attach(server);
  return { app, server };
}

module.exports = { createApp, createServer };

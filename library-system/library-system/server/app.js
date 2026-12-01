'use strict';
const path = require('path');
const express = require('express');
const { open } = require('./db/database');
const { seed } = require('./db/seed');
const { createApi, apiNotFound, errorHandler } = require('./api');

const cors = (origin) => (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Vary', 'Origin');
  return req.method === 'OPTIONS' ? res.sendStatus(204) : next();
};

function createApp(opts = {}) {
  const db = opts.db || open(opts.dbFile || process.env.DB_PATH || path.join(__dirname, '..', 'data', 'library.db'));
  seed(db, { log: opts.silent ? () => {} : console.log });

  const app = express();
  app.disable('x-powered-by');
  // Bearer-token auth (no cookies), so a permissive CORS default is safe; restrict with CORS_ORIGIN in production.
  app.use('/api', cors(opts.corsOrigin || process.env.CORS_ORIGIN || '*'), express.json({ limit: '100kb' }),
    createApi(db, opts), apiNotFound, errorHandler);
  app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); next(); });
  app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));
  return { app, db };
}

module.exports = { createApp };

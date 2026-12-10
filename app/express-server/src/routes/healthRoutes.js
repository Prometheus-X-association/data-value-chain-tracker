const express = require('express');
const mongoose = require('mongoose');

const PING_TIMEOUT_MS = 2000;

const pingMongo = async () => {
  if (mongoose.connection.readyState !== 1) {
    return false;
  }
  let timer;
  try {
    await Promise.race([
      mongoose.connection.db.admin().ping(),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('MongoDB ping timed out')), PING_TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
};

const router = express.Router();

// Probes for Docker and orchestrators: no credentials, no session, never cached.
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

// Liveness: the process is up and serving HTTP.
router.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

// Readiness: requests can be served, i.e. MongoDB is reachable.
router.get('/health/ready', async (req, res) => {
  if (await pingMongo()) {
    return res.json({ status: 'ready', mongo: 'up' });
  }
  return res.status(503).json({ status: 'not_ready', mongo: 'down' });
});

module.exports = router;

const fs = require('fs');
const path = require('path');

// Local development outside Docker: read app/express-server/.env if present.
const localEnvFile = path.resolve(__dirname, '../.env');
if (fs.existsSync(localEnvFile)) {
  process.loadEnvFile(localEnvFile);
}

const mongoose = require('mongoose');
const app = require('./app');
const connectWithRetry = require('./config/database');
const Data = require('./models/data');
const logger = require('./lib/logger');
const { assertAuthConfiguration } = require('./lib/auth');

const port = Number(process.env.PORT || 9081);

const start = async () => {
  assertAuthConfiguration();
  await connectWithRetry();

  try {
    await Data.init();
  } catch (error) {
    logger.error(
      `Could not build the unique canonicalKey index (duplicate nodes in the database?): ${error.message}`,
    );
  }

  const server = app.listen(port, () => {
    logger.info(`Server is running on port ${port}`);
  });

  // As PID 1 in the container, node ignores SIGTERM unless it is handled ("docker stop" would wait 10s).
  const shutdown = () => {
    server.close(() => mongoose.disconnect().finally(() => process.exit(0)));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
};

start().catch((error) => {
  logger.error(`Startup failed: ${error.message}`);
  process.exit(1);
});

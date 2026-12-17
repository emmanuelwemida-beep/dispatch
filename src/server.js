const config = require('./config');
const { logger } = require('./logger');
const { connectDB, disconnectDB } = require('./db');
const { createServer } = require('./app');
const { sweep } = require('./services/dispatch');
const realtime = require('./realtime');

// Fail fast with a clear message instead of crashing later on a missing setting.
const REQUIRED = ["MONGODB_URI", "JWT_SECRET"];

async function main() {
  const missing = REQUIRED.filter((name) => !process.env[name]);
  if (missing.length) throw new Error(`Missing environment variables: ${missing.join(', ')}. Copy .env.example to .env and fill them in.`);

  await connectDB(config.mongoUri);
  logger.info('Connected to MongoDB');
  const { server } = createServer();
  server.listen(config.port, () => logger.info({ port: config.port }, 'Dispatch listening (REST and Socket.IO)'));
  // Expired offers move on, waiting deliveries get another try, stale searches are cancelled.
  const timer = setInterval(() => sweep().catch((err) => logger.error({ err }, 'Dispatch sweep failed')), config.dispatch.sweepIntervalMs);

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'Shutting down');
    clearInterval(timer);
    realtime.close();
    server.close();
    await disconnectDB();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  logger.fatal({ err }, 'Could not start');
  process.exit(1);
});

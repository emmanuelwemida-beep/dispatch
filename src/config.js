require('dotenv').config({ quiet: true });

const num = (v, d) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

module.exports = {
  port: num(process.env.PORT, 4200),
  mongoUri: process.env.MONGODB_URI,
  jwtSecret: process.env.JWT_SECRET || (process.env.NODE_ENV === 'test' ? 'test-secret' : ''),
  pricing: {
    currency: process.env.CURRENCY || 'NGN',
    baseFare: num(process.env.BASE_FARE, 50000), // minor units: ₦500
    perKm: num(process.env.PER_KM, 15000), // ₦150 per km
    minimumFare: num(process.env.MINIMUM_FARE, 80000), // ₦800
    averageSpeedKmh: num(process.env.AVERAGE_SPEED_KMH, 25),
  },
  dispatch: {
    radiusKm: num(process.env.DISPATCH_RADIUS_KM, 8),
    offerSeconds: num(process.env.OFFER_SECONDS, 30),
    locationFreshSeconds: num(process.env.LOCATION_FRESH_SECONDS, 120),
    searchTimeoutMinutes: num(process.env.SEARCH_TIMEOUT_MINUTES, 10),
    sweepIntervalMs: num(process.env.SWEEP_INTERVAL_MS, 5000),
    codeAttempts: num(process.env.CODE_ATTEMPTS, 5),
    codeLockMinutes: num(process.env.CODE_LOCK_MINUTES, 15),
  },
};

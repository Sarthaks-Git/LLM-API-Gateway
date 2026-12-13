// MongoDB connection (via Mongoose).
//
// MongoDB is the gateway's long-term memory: projects, API keys and usage
// logs. Mongoose gives us schemas + validation on top of the raw driver.
import mongoose from 'mongoose';
import { logger } from '../lib/logger.js';

export async function connectMongo(uri) {
  // Fail in 5s instead of the default 30s if Mongo isn't reachable at boot.
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
  logger.info('mongo connected');

  // Log connection state changes after startup, but never the URI (it may contain a password).
  mongoose.connection.on('disconnected', () => logger.warn('mongo disconnected'));
  mongoose.connection.on('reconnected', () => logger.info('mongo reconnected'));
}

/** True only when the driver has a live connection (readyState 1 = connected). */
export function isMongoReady() {
  return mongoose.connection.readyState === 1;
}

export async function disconnectMongo() {
  await mongoose.disconnect();
}

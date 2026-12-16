// Real MongoDB for integration tests, using the separate test database from
// vitest.config.js. Each test file starts from an empty database.
import mongoose from 'mongoose';

export async function connectTestDb() {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
  await mongoose.connection.dropDatabase();
  // Build unique indexes now. Otherwise a duplicate could slip in before
  // Mongoose finishes creating them in the background.
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
}

export async function clearTestDb() {
  await Promise.all(Object.values(mongoose.models).map((m) => m.deleteMany({})));
}

export async function disconnectTestDb() {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
}

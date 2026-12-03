const mongoose = require('mongoose');

/**
 * Connects to MongoDB using the MONGO_URI environment variable.
 * Exits the process if the initial database connection fails.
 */
const connectDB = async () => {
  try {
    if (mongoose.connection.readyState === 1 || mongoose.connection.readyState === 2) {
      return mongoose.connection;
    }

    const maxPoolSize = Math.max(
      2,
      Number.parseInt(process.env.MONGO_MAX_POOL_SIZE || '20', 10) || 20
    );
    const minPoolSize = Math.min(
      maxPoolSize,
      Math.max(0, Number.parseInt(process.env.MONGO_MIN_POOL_SIZE || '2', 10) || 2)
    );

    const conn = await mongoose.connect(process.env.MONGO_URI, {
      maxPoolSize,
      minPoolSize,
      maxIdleTimeMS: 60000,
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 45000,
    });
    console.log(`MongoDB connected: ${conn.connection.host}`);
    return conn;
  } catch (error) {
    console.error(`MongoDB connection error: ${error.message}`);
    process.exit(1);
  }
};

module.exports = connectDB;

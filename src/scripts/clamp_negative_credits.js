const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const mongoose = require('mongoose');
const env = require('../config/env');
const { sanitizeNegativeCreditsInDatabase } = require('../utils/creditHelpers');

async function run() {
  await mongoose.connect(env.mongoUri);
  const result = await sanitizeNegativeCreditsInDatabase(mongoose.connection.db);
  console.log('Negative credits cleanup complete:', JSON.stringify(result));
  await mongoose.disconnect();
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Failed to clamp negative credits:', err);
    process.exit(1);
  });

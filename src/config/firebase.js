const admin = require('firebase-admin');
const path = require('path');
const fs = require('fs');
const logger = require('../utils/logger');

let firebaseApp = null;
let hasServiceAccount = false;

const initFirebase = () => {
  if (firebaseApp) return firebaseApp;
  if (admin.apps && admin.apps.length > 0) {
    try {
      firebaseApp = admin.app();
    } catch (_) {
      firebaseApp = admin.apps[0];
    }
    return firebaseApp;
  }

  try {
    const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_KEY || './config/firebaseServiceAccount.json';
    const absolutePath = path.resolve(process.cwd(), serviceAccountPath);

    if (fs.existsSync(absolutePath)) {
      const serviceAccount = require(absolutePath);
      firebaseApp = admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        projectId: process.env.FIREBASE_PROJECT_ID || serviceAccount.project_id || 'chatiing-b9ee4',
      });
      hasServiceAccount = true;
      logger.info('[Firebase Admin] Initialized with service account certificate.');
    } else {
      firebaseApp = admin.initializeApp({
        projectId: process.env.FIREBASE_PROJECT_ID || 'chatiing-b9ee4',
      });
      hasServiceAccount = Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS);
      logger.warn(
        `[Firebase Admin] Service account file not found at ${serviceAccountPath}; initialized with projectId="${process.env.FIREBASE_PROJECT_ID || 'chatiing-b9ee4'}" (ID token verification active, FCM multicast requires service account credentials).`
      );
    }
  } catch (error) {
    logger.warn(`[Firebase Admin] Initialization failed: ${error.message}`);
  }

  return firebaseApp;
};

const verifyFirebaseIdToken = async (idToken) => {
  if (!idToken || typeof idToken !== 'string') {
    throw new Error('Firebase ID token is required.');
  }
  initFirebase();
  if (!admin.apps || admin.apps.length === 0) {
    throw new Error('Firebase Admin is not initialized on the server.');
  }
  return await admin.auth().verifyIdToken(idToken.trim());
};

const isFirebaseServiceAccountConfigured = () => {
  initFirebase();
  return hasServiceAccount;
};

module.exports = {
  initFirebase,
  verifyFirebaseIdToken,
  isFirebaseServiceAccountConfigured,
  admin,
};

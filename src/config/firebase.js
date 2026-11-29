const admin = require('firebase-admin');
const path = require('path');
const fs = require('fs');
const logger = require('../utils/logger');

let firebaseApp = null;
let hasServiceAccount = false;

const _loadServiceAccountFromEnv = () => {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      const parsed = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      if (parsed && parsed.private_key && parsed.client_email) {
        parsed.private_key = String(parsed.private_key).replace(/\\n/g, '\n');
        return parsed;
      }
    } catch (_) {}
  }

  if (process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
    return {
      project_id: process.env.FIREBASE_PROJECT_ID || 'chatiing-b9ee4',
      client_email: process.env.FIREBASE_CLIENT_EMAIL.trim(),
      private_key: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
    };
  }
  return null;
};

const _findServiceAccountFile = () => {
  const backendRoot = path.resolve(__dirname, '../..');
  const configured = process.env.FIREBASE_SERVICE_ACCOUNT_KEY || './config/firebaseServiceAccount.json';

  const candidates = [
    path.resolve(process.cwd(), configured),
    path.resolve(backendRoot, configured),
    path.resolve(backendRoot, 'config/firebaseServiceAccount.json'),
    path.resolve(__dirname, 'firebaseServiceAccount.json'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }

  // Also auto-detect Firebase Console's default downloaded filename inside backend/config/
  const configDir = path.resolve(backendRoot, 'config');
  if (fs.existsSync(configDir)) {
    const match = fs.readdirSync(configDir).find(
      (f) => f.endsWith('.json') && /firebase|adminsdk|serviceAccount/i.test(f)
    );
    if (match) {
      return path.join(configDir, match);
    }
  }

  return null;
};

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
    const envCreds = _loadServiceAccountFromEnv();
    const resolvedFile = envCreds ? null : _findServiceAccountFile();

    if (envCreds) {
      firebaseApp = admin.initializeApp({
        credential: admin.credential.cert(envCreds),
        projectId: process.env.FIREBASE_PROJECT_ID || envCreds.project_id || 'chatiing-b9ee4',
      });
      hasServiceAccount = true;
      logger.info('[Firebase Admin] Initialized with service account credentials from environment.');
    } else if (resolvedFile) {
      const serviceAccount = JSON.parse(fs.readFileSync(resolvedFile, 'utf8'));
      firebaseApp = admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        projectId: process.env.FIREBASE_PROJECT_ID || serviceAccount.project_id || 'chatiing-b9ee4',
      });
      hasServiceAccount = true;
      logger.info(`[Firebase Admin] Initialized with service account file: ${resolvedFile}`);
    } else {
      firebaseApp = admin.initializeApp({
        projectId: process.env.FIREBASE_PROJECT_ID || 'chatiing-b9ee4',
      });
      hasServiceAccount = Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS);
      logger.warn(
        `[Firebase Admin] Service account file not found; initialized with projectId="${process.env.FIREBASE_PROJECT_ID || 'chatiing-b9ee4'}" (ID token verification active, FCM multicast requires service account credentials).`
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
  _loadServiceAccountFromEnv,
  _findServiceAccountFile,
  admin,
};

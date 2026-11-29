const admin = require('firebase-admin');
const path = require('path');
const fs = require('fs');
const logger = require('../utils/logger');

let firebaseApp = null;
let clientAuthApp = null;
let hasServiceAccount = false;
let activeServiceAccountProjectId = null;

/**
 * Reads shared Flutter/Firebase project metadata from repo firebase.json,
 * falling back to the project configured in lib/firebase_options.dart.
 */
const _resolveClientProjectConfig = () => {
  const defaultProjectId = (process.env.FIREBASE_PROJECT_ID || '').trim() || 'chatpapp-58755';
  const defaultBucket = `${defaultProjectId}.firebasestorage.app`;

  try {
    const firebaseJsonPath = path.resolve(__dirname, '../../../firebase.json');
    if (fs.existsSync(firebaseJsonPath)) {
      const parsed = JSON.parse(fs.readFileSync(firebaseJsonPath, 'utf8'));
      const dartProject = parsed?.flutter?.platforms?.dart?.['lib/firebase_options.dart']?.projectId;
      const androidProject = parsed?.flutter?.platforms?.android?.default?.projectId;
      const projectId = (process.env.FIREBASE_PROJECT_ID || dartProject || androidProject || 'chatpapp-58755').trim();
      return {
        projectId,
        storageBucket: `${projectId}.firebasestorage.app`,
      };
    }
  } catch (_) {}

  return { projectId: defaultProjectId, storageBucket: defaultBucket };
};

const _normalizePrivateKey = (rawKey) => {
  if (!rawKey) return '';
  return String(rawKey)
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/\\n/g, '\n');
};

const _normalizeServiceAccount = (parsed, fallbackProjectId) => {
  if (!parsed || typeof parsed !== 'object') return null;
  if (!parsed.client_email || !parsed.private_key) return null;
  return {
    ...parsed,
    project_id: (parsed.project_id || fallbackProjectId || 'chatpapp-58755').trim(),
    client_email: String(parsed.client_email).trim(),
    private_key: _normalizePrivateKey(parsed.private_key),
  };
};

const _loadServiceAccountFromEnv = () => {
  const { projectId } = _resolveClientProjectConfig();

  if (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64) {
    try {
      const decoded = Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_BASE64.trim(), 'base64').toString('utf8');
      const normalized = _normalizeServiceAccount(JSON.parse(decoded), projectId);
      if (normalized) return normalized;
    } catch (_) {}
  }

  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      const normalized = _normalizeServiceAccount(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON), projectId);
      if (normalized) return normalized;
    } catch (_) {}
  }

  if (process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
    return _normalizeServiceAccount(
      {
        project_id: projectId,
        client_email: process.env.FIREBASE_CLIENT_EMAIL,
        private_key: process.env.FIREBASE_PRIVATE_KEY,
      },
      projectId
    );
  }
  return null;
};

const _readValidServiceAccountMeta = (filePath) => {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && parsed.type === 'service_account' && parsed.client_email && parsed.private_key) {
      return { path: filePath, projectId: (parsed.project_id || '').trim() };
    }
    return null;
  } catch (_) {
    return null;
  }
};

const _findServiceAccountFile = (preferredProjectId = null) => {
  const targetProjectId = (preferredProjectId || _resolveClientProjectConfig().projectId || '').trim();
  const backendRoot = path.resolve(__dirname, '../..');
  const configured = process.env.FIREBASE_SERVICE_ACCOUNT_KEY || './config/firebaseServiceAccount.json';

  const orderedCandidates = [
    path.resolve(process.cwd(), configured),
    path.resolve(backendRoot, configured),
    path.resolve(backendRoot, 'config/firebaseServiceAccount.json'),
    path.resolve(backendRoot, 'src/config/firebaseServiceAccount.json'),
    path.resolve(backendRoot, 'firebaseServiceAccount.json'),
    path.resolve(__dirname, 'firebaseServiceAccount.json'),
  ];

  // Include all valid JSONs in config/ & backend dirs, preferring standard names
  const scanDirs = [path.resolve(backendRoot, 'config'), __dirname, backendRoot];
  for (const dir of scanDirs) {
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    const prioritized = [
      ...files.filter((f) => /firebase|adminsdk|serviceAccount/i.test(f)),
      ...files.filter((f) => !/firebase|adminsdk|serviceAccount/i.test(f)),
    ];
    for (const file of prioritized) {
      orderedCandidates.push(path.join(dir, file));
    }
  }

  const seen = new Set();
  const validMetas = [];
  for (const candidate of orderedCandidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    const meta = _readValidServiceAccountMeta(candidate);
    if (meta) {
      if (targetProjectId && meta.projectId === targetProjectId) {
        return meta.path; // Strictly prioritize key matching app projectId
      }
      validMetas.push(meta);
    }
  }

  return validMetas.length > 0 ? validMetas[0].path : null;
};

const initFirebase = () => {
  if (firebaseApp) return firebaseApp;
  const { projectId, storageBucket } = _resolveClientProjectConfig();

  if (admin.apps && admin.apps.length > 0) {
    try {
      firebaseApp = admin.app();
    } catch (_) {
      firebaseApp = admin.apps[0];
    }
    hasServiceAccount = Boolean(
      hasServiceAccount ||
        firebaseApp?.options?.credential ||
        process.env.GOOGLE_APPLICATION_CREDENTIALS
    );
    activeServiceAccountProjectId =
      activeServiceAccountProjectId || firebaseApp?.options?.projectId || null;
    return firebaseApp;
  }

  try {
    const envCreds = _loadServiceAccountFromEnv();
    const resolvedFile = envCreds ? null : _findServiceAccountFile();
    const fileCreds = resolvedFile
      ? _normalizeServiceAccount(JSON.parse(fs.readFileSync(resolvedFile, 'utf8')), projectId)
      : null;
    const activeCreds = envCreds || fileCreds;

    if (activeCreds) {
      activeServiceAccountProjectId = activeCreds.project_id || projectId;
      if (activeServiceAccountProjectId !== projectId) {
        logger.warn(
          `[Firebase Admin] Project mismatch: loaded key is "${activeServiceAccountProjectId}", while Flutter app uses "${projectId}". FCM push to "${projectId}" devices will fail SenderId check unless both match.`
        );
        // Keep dedicated projectId-matched verifier app so Google Sign-In tokens stay valid
        try {
          clientAuthApp =
            admin.apps.find((a) => a && a.name === 'client-auth-verify') ||
            admin.initializeApp({ projectId, storageBucket }, 'client-auth-verify');
        } catch (_) {}
      }
      firebaseApp = admin.initializeApp({
        credential: admin.credential.cert(activeCreds),
        projectId: activeServiceAccountProjectId,
        storageBucket: `${activeServiceAccountProjectId}.firebasestorage.app`,
      });
      hasServiceAccount = true;
      logger.info(
        envCreds
          ? `[Firebase Admin] Initialized project "${activeServiceAccountProjectId}" with environment service account credentials.`
          : `[Firebase Admin] Initialized project "${activeServiceAccountProjectId}" with service account file: ${resolvedFile}`
      );
    } else {
      firebaseApp = admin.initializeApp({
        projectId,
        storageBucket,
      });
      hasServiceAccount = Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS);
      logger.warn(
        `[Firebase Admin] Service account key missing for projectId="${projectId}" (ID token verification active, FCM push requires downloading private key JSON from Firebase Console -> Project Settings -> Service Accounts).`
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
  const cleanToken = idToken.trim();
  if (clientAuthApp) {
    try {
      return await clientAuthApp.auth().verifyIdToken(cleanToken);
    } catch (_) {}
  }
  return await admin.auth().verifyIdToken(cleanToken);
};

const isFirebaseServiceAccountConfigured = () => {
  initFirebase();
  return hasServiceAccount;
};

const getFirebaseStatus = () => {
  initFirebase();
  const { projectId: clientProjectId } = _resolveClientProjectConfig();
  return {
    fcmConfigured: Boolean(hasServiceAccount),
    serviceAccountProjectId: activeServiceAccountProjectId,
    clientProjectId,
    projectMismatch: Boolean(
      hasServiceAccount &&
        activeServiceAccountProjectId &&
        clientProjectId &&
        activeServiceAccountProjectId !== clientProjectId
    ),
  };
};

module.exports = {
  initFirebase,
  verifyFirebaseIdToken,
  isFirebaseServiceAccountConfigured,
  getFirebaseStatus,
  _resolveClientProjectConfig,
  _loadServiceAccountFromEnv,
  _findServiceAccountFile,
  admin,
};

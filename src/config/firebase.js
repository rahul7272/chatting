const admin = require('firebase-admin');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const logger = require('../utils/logger');

let firebaseApp = null;
let clientAuthApp = null;
let hasServiceAccount = false;
let activeServiceAccountProjectId = null;
let activeClientProjectId = null;
let activeWebClientId = '';
let activeRegisteredSha1s = [];
let activeConfigUpdatedAtMs = 0;
let lastRefreshCheckAtMs = 0;
let configSource = 'unconfigured'; // 'mongodb' | 'env' | 'file' | 'unconfigured'

const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
let googleJwksCache = { keys: [], expiresAt: 0 };

const _normalizeSha1HexList = (list) => {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const normalized = [];
  for (const item of list) {
    const clean = String(item || '')
      .replace(/[^0-9a-fA-F]/g, '')
      .toLowerCase();
    if (clean.length === 40 && !seen.has(clean)) {
      seen.add(clean);
      normalized.push(clean);
    }
  }
  return normalized;
};

const _normalizePrivateKey = (rawKey) => {
  if (!rawKey) return '';
  return String(rawKey)
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/\\n/g, '\n');
};

const _normalizeServiceAccount = (parsed, fallbackProjectId = '') => {
  if (!parsed || typeof parsed !== 'object') return null;
  const clientEmail = (parsed.client_email || parsed.clientEmail || '').trim();
  const privateKey = _normalizePrivateKey(parsed.private_key || parsed.privateKey || '');
  if (!clientEmail || !privateKey) return null;

  const projectId = (parsed.project_id || parsed.projectId || fallbackProjectId || '').trim();
  return {
    type: (parsed.type || 'service_account').trim(),
    project_id: projectId,
    private_key_id: (parsed.private_key_id || parsed.privateKeyId || '').trim(),
    private_key: privateKey,
    client_email: clientEmail,
    client_id: (parsed.client_id || parsed.clientId || '').trim(),
    auth_uri: (parsed.auth_uri || parsed.authUri || 'https://accounts.google.com/o/oauth2/auth').trim(),
    token_uri: (parsed.token_uri || parsed.tokenUri || 'https://oauth2.googleapis.com/token').trim(),
    auth_provider_x509_cert_url: (
      parsed.auth_provider_x509_cert_url ||
      parsed.authProviderX509CertUrl ||
      'https://www.googleapis.com/oauth2/v1/certs'
    ).trim(),
    client_x509_cert_url: (parsed.client_x509_cert_url || parsed.clientX509CertUrl || '').trim(),
    universe_domain: (parsed.universe_domain || parsed.universeDomain || 'googleapis.com').trim(),
  };
};

/**
 * Reads optional fallback project metadata from env or Flutter config files when DB isn't loaded.
 * Contains zero hardcoded project IDs.
 */
const _resolveClientProjectConfig = () => {
  if (activeClientProjectId) {
    return {
      projectId: activeClientProjectId,
      storageBucket: `${activeClientProjectId}.firebasestorage.app`,
    };
  }

  const envProjectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
  try {
    const firebaseJsonPath = path.resolve(__dirname, '../../../firebase.json');
    if (fs.existsSync(firebaseJsonPath)) {
      const parsed = JSON.parse(fs.readFileSync(firebaseJsonPath, 'utf8'));
      const dartProject = parsed?.flutter?.platforms?.dart?.['lib/firebase_options.dart']?.projectId;
      const androidProject = parsed?.flutter?.platforms?.android?.default?.projectId;
      const projectId = (envProjectId || dartProject || androidProject || '').trim();
      if (projectId) {
        return { projectId, storageBucket: `${projectId}.firebasestorage.app` };
      }
    }
  } catch (_) {}

  try {
    const googleServicesPath = path.resolve(__dirname, '../../../android/app/google-services.json');
    if (fs.existsSync(googleServicesPath)) {
      const gs = JSON.parse(fs.readFileSync(googleServicesPath, 'utf8'));
      const gsProject = (envProjectId || gs?.project_info?.project_id || '').trim();
      if (gsProject) {
        return {
          projectId: gsProject,
          storageBucket: gs?.project_info?.storage_bucket || `${gsProject}.firebasestorage.app`,
        };
      }
    }
  } catch (_) {}

  return {
    projectId: envProjectId,
    storageBucket: envProjectId ? `${envProjectId}.firebasestorage.app` : '',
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
        return meta.path;
      }
      validMetas.push(meta);
    }
  }

  return validMetas.length > 0 ? validMetas[0].path : null;
};

const _extractWebClientId = (primary, clients = []) => {
  const findType3 = (list) =>
    (Array.isArray(list) ? list : []).find((o) => Number(o?.client_type) === 3 && o?.client_id)?.client_id || '';

  return (
    findType3(primary?.oauth_client) ||
    findType3(primary?.services?.appinvite_service?.other_platform_oauth_client) ||
    clients.map((c) => findType3(c?.oauth_client) || findType3(c?.services?.appinvite_service?.other_platform_oauth_client)).find(Boolean) ||
    ''
  ).trim();
};

const _extractClientFromGoogleServices = (gsObj, preferredPackage = 'com.saptaswaracademy.app') => {
  if (!gsObj || typeof gsObj !== 'object') return null;
  const pi = gsObj.project_info || {};
  const clients = Array.isArray(gsObj.client) ? gsObj.client : [];
  const primary =
    (preferredPackage
      ? clients.find((c) => c?.client_info?.android_client_info?.package_name === preferredPackage)
      : null) ||
    clients.find((c) => c?.client_info?.android_client_info?.package_name === 'com.saptaswaracademy.app') ||
    clients.find((c) => c?.client_info?.android_client_info?.package_name === 'com.example.chatting') ||
    clients[0];

  const projectId = (pi.project_id || '').trim();
  const webClientId = _extractWebClientId(primary, clients);
  const primaryPackageName = (primary?.client_info?.android_client_info?.package_name || '').trim();
  const registeredSha1s = _normalizeSha1HexList(
    (Array.isArray(primary?.oauth_client) ? primary.oauth_client : [])
      .filter((o) => {
        if (Number(o?.client_type) !== 1) return false;
        const oauthPkg = (o?.android_info?.package_name || '').trim();
        return !primaryPackageName || !oauthPkg || oauthPkg === primaryPackageName;
      })
      .map((o) => o?.android_info?.certificate_hash)
  );
  return {
    ...(projectId ? { projectId, authDomain: `${projectId}.firebaseapp.com` } : {}),
    ...(pi.project_number ? { messagingSenderId: String(pi.project_number).trim() } : {}),
    ...(pi.storage_bucket ? { storageBucket: String(pi.storage_bucket).trim() } : {}),
    ...(webClientId ? { webClientId } : {}),
    ...(primary
      ? {
          android: {
            apiKey: (primary?.api_key?.[0]?.current_key || '').trim(),
            appId: (primary?.client_info?.mobilesdk_app_id || '').trim(),
            packageName: primaryPackageName,
            registeredSha1s,
          },
        }
      : {}),
  };
};

/**
 * Extracts initial client config from existing project files solely for first-time DB migration.
 */
const _readLegacyClientConfigForMigration = () => {
  const result = {
    projectId: '',
    messagingSenderId: '',
    storageBucket: '',
    authDomain: '',
    webClientId: '',
    android: { apiKey: '', appId: '', packageName: '', registeredSha1s: [] },
    ios: { apiKey: '', appId: '', bundleId: '' },
    web: { apiKey: '', appId: '', authDomain: '', measurementId: '' },
  };

  try {
    const gsPath = path.resolve(__dirname, '../../../android/app/google-services.json');
    if (fs.existsSync(gsPath)) {
      const gs = JSON.parse(fs.readFileSync(gsPath, 'utf8'));
      const extracted = _extractClientFromGoogleServices(gs);
      if (extracted) {
        result.projectId = extracted.projectId || '';
        result.messagingSenderId = extracted.messagingSenderId || '';
        result.storageBucket = extracted.storageBucket || '';
        result.authDomain = extracted.authDomain || '';
        result.webClientId = extracted.webClientId || '';
        if (extracted.android) {
          result.android = extracted.android;
        }
      }
    }
  } catch (_) {}

  try {
    const dartOptionsPath = path.resolve(__dirname, '../../../lib/firebase_options.dart');
    if (fs.existsSync(dartOptionsPath)) {
      const src = fs.readFileSync(dartOptionsPath, 'utf8');
      const extractBlock = (name) => {
        const m = src.match(new RegExp(`static const FirebaseOptions ${name} = FirebaseOptions\\(([\\s\\S]*?)\\);`));
        if (!m) return {};
        const block = m[1];
        const readKey = (k) => {
          const km = block.match(new RegExp(`${k}:\\s*'([^']*)'`));
          return km ? km[1].trim() : '';
        };
        return {
          apiKey: readKey('apiKey'),
          appId: readKey('appId'),
          messagingSenderId: readKey('messagingSenderId'),
          projectId: readKey('projectId'),
          authDomain: readKey('authDomain'),
          storageBucket: readKey('storageBucket'),
          iosBundleId: readKey('iosBundleId'),
          measurementId: readKey('measurementId'),
        };
      };

      const webBlock = extractBlock('web');
      const androidBlock = extractBlock('android');
      const iosBlock = extractBlock('ios');

      result.projectId = result.projectId || webBlock.projectId || androidBlock.projectId || iosBlock.projectId || '';
      result.messagingSenderId =
        result.messagingSenderId || webBlock.messagingSenderId || androidBlock.messagingSenderId || '';
      result.storageBucket = result.storageBucket || webBlock.storageBucket || androidBlock.storageBucket || '';
      result.authDomain = result.authDomain || webBlock.authDomain || '';

      if (androidBlock.apiKey && androidBlock.appId && !result.android.apiKey) {
        result.android.apiKey = androidBlock.apiKey;
        result.android.appId = androidBlock.appId;
      }
      if (webBlock.apiKey && webBlock.appId) {
        result.web = {
          apiKey: webBlock.apiKey,
          appId: webBlock.appId,
          authDomain: webBlock.authDomain || result.authDomain,
          measurementId: webBlock.measurementId || '',
        };
      }
      if (iosBlock.apiKey && iosBlock.appId) {
        result.ios = {
          apiKey: iosBlock.apiKey,
          appId: iosBlock.appId,
          bundleId: iosBlock.iosBundleId || result.android.packageName || '',
        };
      }
    }
  } catch (_) {}

  return result;
};

const _resetAppsForReload = async () => {
  const appsToDelete = [...(admin.apps || [])];
  for (const appInstance of appsToDelete) {
    if (!appInstance) continue;
    try {
      await appInstance.delete();
    } catch (_) {}
  }
  firebaseApp = null;
  clientAuthApp = null;
  hasServiceAccount = false;
  activeServiceAccountProjectId = null;
};

const _initializeWithCredentials = ({ creds, clientProjectId, storageBucket, sourceLabel, detailMessage }) => {
  const saProjectId = (creds?.project_id || clientProjectId || '').trim();
  const effectiveClientProjectId = (clientProjectId || saProjectId || '').trim();
  activeClientProjectId = effectiveClientProjectId || null;

  if (creds && saProjectId) {
    activeServiceAccountProjectId = saProjectId;
    if (effectiveClientProjectId && saProjectId !== effectiveClientProjectId) {
      logger.warn(
        `[Firebase Admin] Project mismatch: server key is "${saProjectId}", client config is "${effectiveClientProjectId}". FCM push may fail SenderId check unless both match.`
      );
      try {
        clientAuthApp =
          admin.apps.find((a) => a && a.name === 'client-auth-verify') ||
          admin.initializeApp(
            {
              projectId: effectiveClientProjectId,
              storageBucket: storageBucket || `${effectiveClientProjectId}.firebasestorage.app`,
            },
            'client-auth-verify'
          );
      } catch (_) {}
    }

    firebaseApp = admin.initializeApp({
      credential: admin.credential.cert(creds),
      projectId: saProjectId,
      storageBucket: `${saProjectId}.firebasestorage.app`,
    });
    hasServiceAccount = true;
    configSource = sourceLabel;
    logger.info(detailMessage || `[Firebase Admin] Initialized project "${saProjectId}" (${sourceLabel}).`);
    return firebaseApp;
  }

  if (effectiveClientProjectId) {
    firebaseApp = admin.initializeApp({
      projectId: effectiveClientProjectId,
      storageBucket: storageBucket || `${effectiveClientProjectId}.firebasestorage.app`,
    });
    hasServiceAccount = Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS);
    configSource = sourceLabel || 'unconfigured';
    logger.warn(
      `[Firebase Admin] Service account key missing for project "${effectiveClientProjectId}". Configure credentials in Admin Panel -> Firebase Settings.`
    );
    return firebaseApp;
  }

  hasServiceAccount = false;
  configSource = 'unconfigured';
  return null;
};

/**
 * Hot-reloads Firebase Admin directly from a MongoDB FirebaseConfig document.
 */
const reloadFirebaseFromConfig = async (dbDoc) => {
  await _resetAppsForReload();

  const clientProj = (dbDoc?.clientConfig?.projectId || '').trim();
  const clientBucket = (dbDoc?.clientConfig?.storageBucket || '').trim();
  activeWebClientId = (dbDoc?.clientConfig?.webClientId || '').trim();
  activeRegisteredSha1s = _normalizeSha1HexList(dbDoc?.clientConfig?.android?.registeredSha1s);
  activeConfigUpdatedAtMs = dbDoc?.updatedAt ? new Date(dbDoc.updatedAt).getTime() || Date.now() : Date.now();
  const normalizedSa = _normalizeServiceAccount(dbDoc?.serviceAccount, clientProj);

  if (normalizedSa || clientProj) {
    return _initializeWithCredentials({
      creds: normalizedSa,
      clientProjectId: clientProj,
      storageBucket: clientBucket,
      sourceLabel: 'mongodb',
      detailMessage: `[Firebase Admin] Initialized project "${normalizedSa?.project_id || clientProj}" from MongoDB configuration.`,
    });
  }

  return initFirebase();
};

/**
 * Loads Firebase configuration from MongoDB after DB connects.
 * If DB has no config yet, seeds once from server env/files if present.
 */
const loadFirebaseConfigFromDb = async ({ seedIfEmpty = true } = {}) => {
  if (mongoose.connection.readyState !== 1) {
    return null;
  }

  const FirebaseConfig = require('../models/FirebaseConfig');
  let doc = await FirebaseConfig.getSingleton();

  if (!doc && seedIfEmpty) {
    const clientCfg = _readLegacyClientConfigForMigration();
    const envCreds = _loadServiceAccountFromEnv();
    const filePath = envCreds ? null : _findServiceAccountFile(clientCfg.projectId);
    const fileCreds = filePath
      ? _normalizeServiceAccount(JSON.parse(fs.readFileSync(filePath, 'utf8')), clientCfg.projectId)
      : null;
    const sa = envCreds || fileCreds;

    if (sa || clientCfg.projectId) {
      const payload = {
        key: 'global',
        updatedBy: 'Initial Migration',
        clientConfig: {
          ...clientCfg,
          projectId: clientCfg.projectId || sa?.project_id || '',
          storageBucket:
            clientCfg.storageBucket ||
            ((clientCfg.projectId || sa?.project_id) ? `${clientCfg.projectId || sa?.project_id}.firebasestorage.app` : ''),
          authDomain:
            clientCfg.authDomain ||
            ((clientCfg.projectId || sa?.project_id) ? `${clientCfg.projectId || sa?.project_id}.firebaseapp.com` : ''),
        },
        serviceAccount: sa
          ? {
              type: sa.type,
              projectId: sa.project_id,
              privateKeyId: sa.private_key_id,
              privateKey: sa.private_key,
              clientEmail: sa.client_email,
              clientId: sa.client_id,
              authUri: sa.auth_uri,
              tokenUri: sa.token_uri,
              authProviderX509CertUrl: sa.auth_provider_x509_cert_url,
              clientX509CertUrl: sa.client_x509_cert_url,
              universeDomain: sa.universe_domain,
            }
          : {},
      };

      doc = await FirebaseConfig.findOneAndUpdate(
        { key: 'global' },
        { $setOnInsert: payload },
        { new: true, upsert: true }
      ).lean();
    }
  }

  if (doc && doc?.clientConfig?.projectId) {
    const legacyCfg = _readLegacyClientConfigForMigration();
    const updates = {};
    if (!doc.clientConfig.webClientId && legacyCfg.webClientId && legacyCfg.projectId === doc.clientConfig.projectId) {
      updates['clientConfig.webClientId'] = legacyCfg.webClientId;
    }
    const existingSha1s = _normalizeSha1HexList(doc.clientConfig?.android?.registeredSha1s);
    if (
      existingSha1s.length === 0 &&
      legacyCfg.android?.registeredSha1s?.length > 0 &&
      legacyCfg.projectId === doc.clientConfig.projectId &&
      (!doc.clientConfig?.android?.packageName || doc.clientConfig.android.packageName === legacyCfg.android.packageName)
    ) {
      updates['clientConfig.android.registeredSha1s'] = legacyCfg.android.registeredSha1s;
    }
    if (Object.keys(updates).length > 0) {
      doc = await FirebaseConfig.findOneAndUpdate(
        { key: 'global' },
        { $set: updates },
        { new: true }
      ).lean();
    }
  }

  if (doc) {
    await reloadFirebaseFromConfig(doc);
  }

  return doc;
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
    activeClientProjectId = activeClientProjectId || projectId || null;
    return firebaseApp;
  }

  try {
    const legacyCfg = _readLegacyClientConfigForMigration();
    activeWebClientId = activeWebClientId || legacyCfg.webClientId || '';
    if (activeRegisteredSha1s.length === 0 && legacyCfg.android?.registeredSha1s?.length > 0) {
      activeRegisteredSha1s = legacyCfg.android.registeredSha1s;
    }

    const envCreds = _loadServiceAccountFromEnv();
    const resolvedFile = envCreds ? null : _findServiceAccountFile(projectId);
    const fileCreds = resolvedFile
      ? _normalizeServiceAccount(JSON.parse(fs.readFileSync(resolvedFile, 'utf8')), projectId)
      : null;
    const activeCreds = envCreds || fileCreds;

    return _initializeWithCredentials({
      creds: activeCreds,
      clientProjectId: projectId,
      storageBucket,
      sourceLabel: envCreds ? 'env' : resolvedFile ? 'file' : 'unconfigured',
      detailMessage: envCreds
        ? `[Firebase Admin] Initialized project "${activeCreds?.project_id}" from environment credentials.`
        : resolvedFile
          ? `[Firebase Admin] Initialized project "${activeCreds?.project_id}" from file: ${resolvedFile}`
          : undefined,
    });
  } catch (error) {
    logger.warn(`[Firebase Admin] Initialization failed: ${error.message}`);
  }

  return firebaseApp;
};

const _fetchGoogleJwks = async ({ forceRefresh = false } = {}) => {
  const now = Date.now();
  if (!forceRefresh && googleJwksCache.keys.length > 0 && now < googleJwksCache.expiresAt) {
    return googleJwksCache.keys;
  }

  const res = await fetch(GOOGLE_JWKS_URL);
  if (!res.ok) {
    throw new Error(`Failed to fetch Google OAuth certificates (HTTP ${res.status}).`);
  }

  const body = await res.json();
  const keys = Array.isArray(body?.keys) ? body.keys : [];
  if (keys.length === 0) {
    throw new Error('Google OAuth JWKS endpoint returned no signing keys.');
  }

  const cacheControl = res.headers?.get?.('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const ttlMs = maxAgeMatch ? Math.max(60, Number(maxAgeMatch[1])) * 1000 : 5 * 60 * 1000;
  googleJwksCache = { keys, expiresAt: now + ttlMs };
  return keys;
};

const _getAllowedGoogleAudiences = () => {
  const legacyWebId = _readLegacyClientConfigForMigration().webClientId || '';
  const envWebIds = (process.env.GOOGLE_WEB_CLIENT_ID || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return Array.from(new Set([activeWebClientId, legacyWebId, ...envWebIds].filter(Boolean)));
};

/**
 * Verifies a Google OAuth 2.0 ID token using Google's official JWKS certs
 * and strict issuer/audience/email checks.
 */
const _verifyGoogleOAuthIdToken = async (idToken, options = {}) => {
  const cleanToken = String(idToken || '').trim();
  const decodedHeader = jwt.decode(cleanToken, { complete: true });
  const kid = decodedHeader?.header?.kid;
  if (!kid || decodedHeader?.header?.alg !== 'RS256') {
    throw new Error('Unsupported or malformed Google OAuth ID token header.');
  }

  const allowedAudiences =
    Array.isArray(options.allowedAudiences) && options.allowedAudiences.length > 0
      ? options.allowedAudiences
      : _getAllowedGoogleAudiences();
  if (allowedAudiences.length === 0) {
    throw new Error('Google OAuth webClientId is not configured on the server.');
  }

  let keys = Array.isArray(options.jwks) ? options.jwks : await _fetchGoogleJwks();
  let matchingKey = keys.find((k) => k && k.kid === kid && k.kty === 'RSA');
  if (!matchingKey && !Array.isArray(options.jwks)) {
    keys = await _fetchGoogleJwks({ forceRefresh: true });
    matchingKey = keys.find((k) => k && k.kid === kid && k.kty === 'RSA');
  }
  if (!matchingKey) {
    throw new Error('No matching Google signing key found for OAuth token.');
  }

  const publicKey = crypto.createPublicKey({ key: matchingKey, format: 'jwk' });
  const verified = jwt.verify(cleanToken, publicKey, {
    algorithms: ['RS256'],
    issuer: ['https://accounts.google.com', 'accounts.google.com'],
    audience: allowedAudiences,
  });

  if (verified.email_verified !== true) {
    throw new Error('Google OAuth email address is not verified.');
  }
  if (!verified.email) {
    throw new Error('Verified email claim missing from Google OAuth token.');
  }

  return verified;
};

const verifyFirebaseIdToken = async (idToken) => {
  if (!idToken || typeof idToken !== 'string') {
    throw new Error('Firebase ID token is required.');
  }
  initFirebase();
  if (!admin.apps || admin.apps.length === 0) {
    throw new Error('Firebase Admin is not configured on the server.');
  }
  const cleanToken = idToken.trim();
  if (clientAuthApp) {
    try {
      return await clientAuthApp.auth().verifyIdToken(cleanToken);
    } catch (_) {}
  }
  return await admin.auth().verifyIdToken(cleanToken);
};

const _refreshConfigFromDbIfStale = async () => {
  if (mongoose.connection.readyState !== 1) return false;
  const now = Date.now();
  if (now - lastRefreshCheckAtMs < 5000) return false;
  lastRefreshCheckAtMs = now;
  try {
    const FirebaseConfig = require('../models/FirebaseConfig');
    const meta = await FirebaseConfig.findOne({ key: 'global' }).select('updatedAt clientConfig.projectId').lean();
    if (!meta) return false;
    const dbUpdatedMs = meta.updatedAt ? new Date(meta.updatedAt).getTime() : 0;
    const dbProj = (meta.clientConfig?.projectId || '').trim();
    if ((dbUpdatedMs && dbUpdatedMs !== activeConfigUpdatedAtMs) || (dbProj && dbProj !== activeClientProjectId)) {
      await loadFirebaseConfigFromDb({ seedIfEmpty: false });
      return true;
    }
  } catch (_) {}
  return false;
};

/**
 * Verifies either a Firebase Auth ID token (default) or a direct Google OAuth ID token
 * (`iss = accounts.google.com`) issued for the configured Web Client ID.
 * Auto-reloads MongoDB FirebaseConfig once if an out-of-band DB update changed projectId/webClientId.
 */
const verifyGoogleOrFirebaseToken = async (idToken, options = {}) => {
  if (!idToken || typeof idToken !== 'string' || !idToken.trim()) {
    throw new Error('Authentication ID token is required.');
  }
  const cleanToken = idToken.trim();
  const unverified = jwt.decode(cleanToken, { complete: true });
  const issuer = unverified?.payload?.iss;

  const attemptVerify = async () => {
    if (issuer === 'https://accounts.google.com' || issuer === 'accounts.google.com') {
      const verified = await _verifyGoogleOAuthIdToken(cleanToken, options);
      return { ...verified, tokenSource: 'google_oauth' };
    }
    const decoded = await verifyFirebaseIdToken(cleanToken);
    return { ...decoded, tokenSource: 'firebase' };
  };

  try {
    return await attemptVerify();
  } catch (firstErr) {
    const reloaded = await _refreshConfigFromDbIfStale();
    if (reloaded) {
      return await attemptVerify();
    }
    throw firstErr;
  }
};

const isFirebaseServiceAccountConfigured = () => {
  initFirebase();
  return hasServiceAccount;
};

const getFirebaseStatus = () => {
  initFirebase();
  const legacyCfg = _readLegacyClientConfigForMigration();
  const clientProjectId = activeClientProjectId || legacyCfg.projectId || null;
  const effectiveWebClientId = activeWebClientId || legacyCfg.webClientId || '';
  const effectiveSha1s =
    activeRegisteredSha1s.length > 0 ? activeRegisteredSha1s : legacyCfg.android?.registeredSha1s || [];
  const androidGoogleSignInReady = Boolean(effectiveWebClientId && effectiveSha1s.length > 0);
  return {
    fcmConfigured: Boolean(hasServiceAccount),
    serviceAccountProjectId: activeServiceAccountProjectId,
    clientProjectId,
    source: configSource,
    projectMismatch: Boolean(
      hasServiceAccount &&
        activeServiceAccountProjectId &&
        clientProjectId &&
        activeServiceAccountProjectId !== clientProjectId
    ),
    androidGoogleSignInReady,
    registeredSha1Count: effectiveSha1s.length,
    missingAndroidSha1Warning:
      effectiveSha1s.length === 0
        ? 'No Android SHA-1 certificate fingerprint is registered for this package in google-services.json. Add your APK SHA-1 in Firebase Console and re-import google-services.json.'
        : null,
  };
};

module.exports = {
  initFirebase,
  loadFirebaseConfigFromDb,
  reloadFirebaseFromConfig,
  verifyFirebaseIdToken,
  verifyGoogleOrFirebaseToken,
  isFirebaseServiceAccountConfigured,
  getFirebaseStatus,
  _normalizeSha1HexList,
  _normalizeServiceAccount,
  _extractClientFromGoogleServices,
  _resolveClientProjectConfig,
  _loadServiceAccountFromEnv,
  _findServiceAccountFile,
  _verifyGoogleOAuthIdToken,
  admin,
};

const mongoose = require('mongoose');

const ServiceAccountSchema = new mongoose.Schema(
  {
    type: { type: String, default: 'service_account', trim: true },
    projectId: { type: String, default: '', trim: true },
    privateKeyId: { type: String, default: '', trim: true },
    privateKey: { type: String, default: '' },
    clientEmail: { type: String, default: '', trim: true },
    clientId: { type: String, default: '', trim: true },
    authUri: { type: String, default: 'https://accounts.google.com/o/oauth2/auth', trim: true },
    tokenUri: { type: String, default: 'https://oauth2.googleapis.com/token', trim: true },
    authProviderX509CertUrl: {
      type: String,
      default: 'https://www.googleapis.com/oauth2/v1/certs',
      trim: true,
    },
    clientX509CertUrl: { type: String, default: '', trim: true },
    universeDomain: { type: String, default: 'googleapis.com', trim: true },
  },
  { _id: false }
);

const PlatformAppSchema = new mongoose.Schema(
  {
    apiKey: { type: String, default: '', trim: true },
    appId: { type: String, default: '', trim: true },
    packageName: { type: String, default: '', trim: true },
    registeredSha1s: { type: [String], default: [] },
    bundleId: { type: String, default: '', trim: true },
    clientId: { type: String, default: '', trim: true },
    authDomain: { type: String, default: '', trim: true },
    measurementId: { type: String, default: '', trim: true },
  },
  { _id: false }
);

const ClientConfigSchema = new mongoose.Schema(
  {
    projectId: { type: String, default: '', trim: true },
    messagingSenderId: { type: String, default: '', trim: true },
    storageBucket: { type: String, default: '', trim: true },
    authDomain: { type: String, default: '', trim: true },
    webClientId: { type: String, default: '', trim: true },
    android: { type: PlatformAppSchema, default: () => ({}) },
    ios: { type: PlatformAppSchema, default: () => ({}) },
    web: { type: PlatformAppSchema, default: () => ({}) },
  },
  { _id: false }
);

const FirebaseConfigSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      unique: true,
      default: 'global',
    },
    serviceAccount: {
      type: ServiceAccountSchema,
      default: () => ({}),
    },
    clientConfig: {
      type: ClientConfigSchema,
      default: () => ({}),
    },
    updatedBy: {
      type: String,
      default: 'Admin Console',
      trim: true,
    },
  },
  {
    timestamps: true,
  }
);

FirebaseConfigSchema.statics.getSingleton = async function () {
  return this.findOne({ key: 'global' }).lean();
};

/**
 * Strips private key material before sending config to the Admin Panel UI.
 */
FirebaseConfigSchema.statics.toSafeAdminJson = function (doc) {
  if (!doc) {
    return {
      configured: false,
      serviceAccount: {
        type: 'service_account',
        projectId: '',
        privateKeyId: '',
        hasPrivateKey: false,
        privateKeyPreview: '',
        clientEmail: '',
        clientId: '',
        authUri: 'https://accounts.google.com/o/oauth2/auth',
        tokenUri: 'https://oauth2.googleapis.com/token',
        authProviderX509CertUrl: 'https://www.googleapis.com/oauth2/v1/certs',
        clientX509CertUrl: '',
        universeDomain: 'googleapis.com',
      },
      clientConfig: {
        projectId: '',
        messagingSenderId: '',
        storageBucket: '',
        authDomain: '',
        webClientId: '',
        android: { apiKey: '', appId: '', packageName: '', registeredSha1s: [] },
        ios: { apiKey: '', appId: '', bundleId: '', clientId: '' },
        web: { apiKey: '', appId: '', authDomain: '', measurementId: '' },
      },
      updatedBy: '',
      updatedAt: null,
    };
  }

  const sa = doc.serviceAccount || {};
  const cc = doc.clientConfig || {};
  const hasPrivateKey = Boolean(sa.privateKey && String(sa.privateKey).includes('BEGIN PRIVATE KEY'));

  return {
    configured: Boolean(sa.clientEmail && hasPrivateKey),
    serviceAccount: {
      type: sa.type || 'service_account',
      projectId: sa.projectId || '',
      privateKeyId: sa.privateKeyId || '',
      hasPrivateKey,
      privateKeyPreview: hasPrivateKey ? '-----BEGIN PRIVATE KEY----- ••• (stored securely in MongoDB)' : '',
      clientEmail: sa.clientEmail || '',
      clientId: sa.clientId || '',
      authUri: sa.authUri || 'https://accounts.google.com/o/oauth2/auth',
      tokenUri: sa.tokenUri || 'https://oauth2.googleapis.com/token',
      authProviderX509CertUrl: sa.authProviderX509CertUrl || 'https://www.googleapis.com/oauth2/v1/certs',
      clientX509CertUrl: sa.clientX509CertUrl || '',
      universeDomain: sa.universeDomain || 'googleapis.com',
    },
    clientConfig: {
      projectId: cc.projectId || '',
      messagingSenderId: cc.messagingSenderId || '',
      storageBucket: cc.storageBucket || '',
      authDomain: cc.authDomain || (cc.projectId ? `${cc.projectId}.firebaseapp.com` : ''),
      webClientId: cc.webClientId || '',
      android: {
        apiKey: cc.android?.apiKey || '',
        appId: cc.android?.appId || '',
        packageName: cc.android?.packageName || '',
        registeredSha1s: Array.isArray(cc.android?.registeredSha1s) ? cc.android.registeredSha1s : [],
      },
      ios: {
        apiKey: cc.ios?.apiKey || '',
        appId: cc.ios?.appId || '',
        bundleId: cc.ios?.bundleId || '',
        clientId: cc.ios?.clientId || '',
      },
      web: {
        apiKey: cc.web?.apiKey || '',
        appId: cc.web?.appId || '',
        authDomain: cc.web?.authDomain || cc.authDomain || '',
        measurementId: cc.web?.measurementId || '',
      },
    },
    updatedBy: doc.updatedBy || 'Admin Console',
    updatedAt: doc.updatedAt || null,
  };
};

/**
 * Returns ONLY public mobile/web Firebase SDK options (zero service account secrets).
 */
FirebaseConfigSchema.statics.toPublicClientJson = function (doc) {
  const cc = doc?.clientConfig || {};
  const projectId = (cc.projectId || '').trim();
  const messagingSenderId = (cc.messagingSenderId || '').trim();
  const configured = Boolean(
    projectId &&
      messagingSenderId &&
      ((cc.android?.apiKey && cc.android?.appId) ||
        (cc.web?.apiKey && cc.web?.appId) ||
        (cc.ios?.apiKey && cc.ios?.appId))
  );

  return {
    configured,
    clientConfig: {
      projectId,
      messagingSenderId,
      storageBucket: cc.storageBucket || (projectId ? `${projectId}.firebasestorage.app` : ''),
      authDomain: cc.authDomain || (projectId ? `${projectId}.firebaseapp.com` : ''),
      webClientId: (cc.webClientId || '').trim(),
      android: {
        apiKey: cc.android?.apiKey || '',
        appId: cc.android?.appId || '',
        packageName: cc.android?.packageName || '',
        registeredSha1s: Array.isArray(cc.android?.registeredSha1s) ? cc.android.registeredSha1s : [],
      },
      ios: {
        apiKey: cc.ios?.apiKey || '',
        appId: cc.ios?.appId || '',
        bundleId: cc.ios?.bundleId || '',
        clientId: cc.ios?.clientId || '',
      },
      web: {
        apiKey: cc.web?.apiKey || '',
        appId: cc.web?.appId || '',
        authDomain: cc.web?.authDomain || cc.authDomain || (projectId ? `${projectId}.firebaseapp.com` : ''),
        measurementId: cc.web?.measurementId || '',
      },
    },
    updatedAt: doc?.updatedAt || null,
  };
};

module.exports = mongoose.model('FirebaseConfig', FirebaseConfigSchema);

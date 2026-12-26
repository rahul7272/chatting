const mongoose = require('mongoose');
const FirebaseConfig = require('../models/FirebaseConfig');
const AuditLog = require('../models/AuditLog');
const { writeAuditLog } = require('../utils/auditLogger');
const {
  loadFirebaseConfigFromDb,
  reloadFirebaseFromConfig,
  getFirebaseStatus,
  _normalizeSha1HexList,
  _normalizeServiceAccount,
  _extractClientFromGoogleServices,
} = require('../config/firebase');
const { broadcast } = require('../config/socket');
const { successResponse, errorResponse } = require('../utils/response');
const statusCodes = require('../constants/statusCodes');

const _parseJsonInput = (raw, label) => {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed);
    } catch (_) {
      const err = new Error(`Invalid JSON format provided for ${label}.`);
      err.statusCode = statusCodes.BAD_REQUEST;
      throw err;
    }
  }
  return null;
};
/**
 * Public Firebase mobile/web client SDK configuration (strictly zero secrets).
 * GET /api/v1/app/firebase-config
 */
const getPublicClientConfig = async (req, res, next) => {
  try {
    let doc = null;
    if (mongoose.connection.readyState === 1) {
      doc = (await FirebaseConfig.getSingleton()) || (await loadFirebaseConfigFromDb({ seedIfEmpty: true }));
    }
    return successResponse(res, FirebaseConfig.toPublicClientJson(doc));
  } catch (err) {
    next(err);
  }
};

/**
 * Masked Firebase Admin & Client configuration for Admin Panel.
 * GET /api/v1/admin/firebase-config
 */
const getAdminFirebaseConfig = async (req, res, next) => {
  try {
    let doc = null;
    if (mongoose.connection.readyState === 1) {
      doc = (await FirebaseConfig.getSingleton()) || (await loadFirebaseConfigFromDb({ seedIfEmpty: true }));
    }
    return successResponse(res, {
      ...FirebaseConfig.toSafeAdminJson(doc),
      firebaseStatus: getFirebaseStatus(),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Save Firebase Admin & Client configuration to MongoDB and hot-reload Firebase Admin.
 * PUT /api/v1/admin/firebase-config
 */
const updateAdminFirebaseConfig = async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return errorResponse(
        res,
        'MongoDB is currently disconnected. Cannot persist Firebase configuration.',
        statusCodes.SERVICE_UNAVAILABLE
      );
    }

    const existing = (await FirebaseConfig.getSingleton()) || {};
    const existingSa = existing.serviceAccount || {};
    const existingCc = existing.clientConfig || {};

    const parsedSaJson = _parseJsonInput(req.body?.serviceAccountJson, 'Service Account JSON');
    const parsedGsJson = _parseJsonInput(req.body?.googleServicesJson, 'google-services.json');
    const gsExtracted =
      _extractClientFromGoogleServices(parsedGsJson, req.body?.clientConfig?.android?.packageName) || {};

    const incomingSa = req.body?.serviceAccount || {};
    const incomingCc = req.body?.clientConfig || {};

    // Merge Client SDK config (Admin form inputs override google-services.json auto-extract)
    const nextProjectId = (
      incomingCc.projectId ??
      gsExtracted.projectId ??
      existingCc.projectId ??
      ''
    ).trim();

    const isProjectSwitch = Boolean(
      nextProjectId &&
        existingCc.projectId &&
        nextProjectId !== String(existingCc.projectId).trim()
    );

    const nextAuthDomain = (
      incomingCc.authDomain ??
      gsExtracted.authDomain ??
      (isProjectSwitch ? '' : existingCc.authDomain) ??
      (nextProjectId ? `${nextProjectId}.firebaseapp.com` : '')
    ).trim() || (nextProjectId ? `${nextProjectId}.firebaseapp.com` : '');

    const nextStorageBucket = (
      incomingCc.storageBucket ??
      gsExtracted.storageBucket ??
      (isProjectSwitch ? '' : existingCc.storageBucket) ??
      (nextProjectId ? `${nextProjectId}.firebasestorage.app` : '')
    ).trim() || (nextProjectId ? `${nextProjectId}.firebasestorage.app` : '');

    const nextClientConfig = {
      projectId: nextProjectId,
      messagingSenderId: (
        incomingCc.messagingSenderId ??
        gsExtracted.messagingSenderId ??
        (isProjectSwitch ? '' : existingCc.messagingSenderId) ??
        ''
      ).trim(),
      storageBucket: nextStorageBucket,
      authDomain: nextAuthDomain,
      webClientId: (
        incomingCc.webClientId ??
        gsExtracted.webClientId ??
        (isProjectSwitch ? '' : existingCc.webClientId) ??
        ''
      ).trim(),
      android: {
        apiKey: (
          incomingCc.android?.apiKey ??
          gsExtracted.android?.apiKey ??
          (isProjectSwitch ? '' : existingCc.android?.apiKey) ??
          ''
        ).trim(),
        appId: (
          incomingCc.android?.appId ??
          gsExtracted.android?.appId ??
          (isProjectSwitch ? '' : existingCc.android?.appId) ??
          ''
        ).trim(),
        packageName: (
          incomingCc.android?.packageName ??
          gsExtracted.android?.packageName ??
          existingCc.android?.packageName ??
          ''
        ).trim(),
        registeredSha1s: _normalizeSha1HexList(
          incomingCc.android?.registeredSha1s !== undefined
            ? incomingCc.android.registeredSha1s
            : gsExtracted.android?.registeredSha1s !== undefined
              ? gsExtracted.android.registeredSha1s
              : isProjectSwitch
                ? []
                : existingCc.android?.registeredSha1s
        ),
      },
      ios: {
        apiKey: (incomingCc.ios?.apiKey ?? (isProjectSwitch ? '' : existingCc.ios?.apiKey) ?? '').trim(),
        appId: (incomingCc.ios?.appId ?? (isProjectSwitch ? '' : existingCc.ios?.appId) ?? '').trim(),
        bundleId: (incomingCc.ios?.bundleId ?? existingCc.ios?.bundleId ?? '').trim(),
        clientId: (incomingCc.ios?.clientId ?? (isProjectSwitch ? '' : existingCc.ios?.clientId) ?? '').trim(),
      },
      web: {
        apiKey: (incomingCc.web?.apiKey ?? (isProjectSwitch ? '' : existingCc.web?.apiKey) ?? '').trim(),
        appId: (incomingCc.web?.appId ?? (isProjectSwitch ? '' : existingCc.web?.appId) ?? '').trim(),
        authDomain: (incomingCc.web?.authDomain ?? nextAuthDomain ?? '').trim(),
        measurementId: (
          incomingCc.web?.measurementId ??
          (isProjectSwitch ? '' : existingCc.web?.measurementId) ??
          ''
        ).trim(),
      },
    };

    // Merge Service Account config (preserve stored privateKey if omitted on edit)
    const saRawSource = parsedSaJson || incomingSa;
    const candidatePrivateKey = (saRawSource.private_key ?? saRawSource.privateKey ?? '').trim();
    const effectivePrivateKey = candidatePrivateKey || existingSa.privateKey || '';
    const effectiveClientEmail = (
      saRawSource.client_email ??
      saRawSource.clientEmail ??
      existingSa.clientEmail ??
      ''
    ).trim();
    const effectiveSaProjectId = (
      saRawSource.project_id ??
      saRawSource.projectId ??
      existingSa.projectId ??
      nextProjectId ??
      ''
    ).trim();

    const normalizedSa = _normalizeServiceAccount(
      {
        type: saRawSource.type || existingSa.type || 'service_account',
        project_id: effectiveSaProjectId,
        private_key_id: saRawSource.private_key_id ?? saRawSource.privateKeyId ?? existingSa.privateKeyId ?? '',
        private_key: effectivePrivateKey,
        client_email: effectiveClientEmail,
        client_id: saRawSource.client_id ?? saRawSource.clientId ?? existingSa.clientId ?? '',
        auth_uri: saRawSource.auth_uri ?? saRawSource.authUri ?? existingSa.authUri,
        token_uri: saRawSource.token_uri ?? saRawSource.tokenUri ?? existingSa.tokenUri,
        auth_provider_x509_cert_url:
          saRawSource.auth_provider_x509_cert_url ??
          saRawSource.authProviderX509CertUrl ??
          existingSa.authProviderX509CertUrl,
        client_x509_cert_url:
          saRawSource.client_x509_cert_url ?? saRawSource.clientX509CertUrl ?? existingSa.clientX509CertUrl ?? '',
        universe_domain: saRawSource.universe_domain ?? saRawSource.universeDomain ?? existingSa.universeDomain,
      },
      nextProjectId
    );

    const nextServiceAccount = normalizedSa
      ? {
          type: normalizedSa.type,
          projectId: normalizedSa.project_id,
          privateKeyId: normalizedSa.private_key_id,
          privateKey: normalizedSa.private_key,
          clientEmail: normalizedSa.client_email,
          clientId: normalizedSa.client_id,
          authUri: normalizedSa.auth_uri,
          tokenUri: normalizedSa.token_uri,
          authProviderX509CertUrl: normalizedSa.auth_provider_x509_cert_url,
          clientX509CertUrl: normalizedSa.client_x509_cert_url,
          universeDomain: normalizedSa.universe_domain,
        }
      : {
          ...existingSa,
          projectId: effectiveSaProjectId,
          clientEmail: effectiveClientEmail,
        };

    const updated = await FirebaseConfig.findOneAndUpdate(
      { key: 'global' },
      {
        $set: {
          serviceAccount: nextServiceAccount,
          clientConfig: nextClientConfig,
          updatedBy: req.user?.name || 'Admin Console',
        },
      },
      { new: true, upsert: true }
    ).lean();

    await reloadFirebaseFromConfig(updated);

    await writeAuditLog({
      req,
      action: 'FIREBASE_CONFIG_UPDATED',
      entity: 'FirebaseConfig',
      entityId: updated._id,
      oldValue: {
        serviceProjectId: existingSa.projectId || '',
        clientProjectId: existingCc.projectId || '',
      },
      newValue: {
        serviceProjectId: nextServiceAccount.projectId || '',
        clientProjectId: nextClientConfig.projectId || '',
      },
    });

    try {
      broadcast('firebase_config_updated', FirebaseConfig.toPublicClientJson(updated));
    } catch (_) {}

    return successResponse(
      res,
      {
        ...FirebaseConfig.toSafeAdminJson(updated),
        firebaseStatus: getFirebaseStatus(),
      },
      'Firebase configuration saved in MongoDB and reloaded live.'
    );
  } catch (err) {
    if (err.statusCode) {
      return errorResponse(res, err.message, err.statusCode);
    }
    next(err);
  }
};

module.exports = {
  getPublicClientConfig,
  getAdminFirebaseConfig,
  updateAdminFirebaseConfig,
};

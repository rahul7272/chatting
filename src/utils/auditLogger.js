const mongoose = require('mongoose');
const AuditLog = require('../models/AuditLog');

/**
 * Resolves the actor metadata from an Express request safely, supporting
 * database ObjectIds across User/Teacher/Admin collections as well as
 * non-ObjectId admin keys (e.g. "dev_admin_id") or background jobs.
 */
function resolveAuditActor(req, explicitActorId = null) {
  const candidate =
    explicitActorId ??
    req?.user?.userId ??
    req?.user?._id ??
    req?.user?.id ??
    req?.admin?.userId ??
    req?.admin?._id ??
    req?.admin?.id ??
    null;

  let actorId = 'SYSTEM';
  if (candidate !== null && candidate !== undefined && String(candidate).trim() !== '') {
    const str = String(candidate).trim();
    actorId = mongoose.Types.ObjectId.isValid(str)
      ? new mongoose.Types.ObjectId(str)
      : str;
  }

  return {
    actorId,
    actorName: String(req?.user?.name || req?.admin?.name || '').trim(),
    actorRole: String(req?.user?.role || req?.admin?.role || '').trim(),
  };
}

/**
 * Normalizes entityId so both Mongo ObjectIds and string business IDs
 * (such as "PAYOUT-20261207-XPUY") are persisted cleanly.
 */
function normalizeEntityId(entityId) {
  if (entityId === null || entityId === undefined || String(entityId).trim() === '') {
    return 'N/A';
  }
  const str = String(entityId).trim();
  if (typeof entityId === 'object' && entityId instanceof mongoose.Types.ObjectId) {
    return entityId;
  }
  return mongoose.Types.ObjectId.isValid(str)
    ? new mongoose.Types.ObjectId(str)
    : str;
}

/**
 * Writes an AuditLog document without throwing if audit logging encounters a transient error.
 */
async function writeAuditLog({
  req = null,
  actorId = null,
  action,
  entity,
  entityId,
  oldValue = null,
  newValue = null,
}) {
  try {
    const actor = resolveAuditActor(req, actorId);
    return await AuditLog.create({
      actorId: actor.actorId,
      actorName: actor.actorName,
      actorRole: actor.actorRole,
      action,
      entity,
      entityId: normalizeEntityId(entityId),
      oldValue,
      newValue,
      ipAddress: req?.ip || '',
      userAgent: typeof req?.get === 'function' ? req.get('user-agent') || '' : '',
    });
  } catch (err) {
    console.warn('Audit log write error:', err.message);
    return null;
  }
}

module.exports = {
  resolveAuditActor,
  normalizeEntityId,
  writeAuditLog,
};

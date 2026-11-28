const jwtHelper = require('../utils/jwtHelper');
const { findAccountById, isAccountActive } = require('../utils/userLocator');

class AuthService {
  /**
   * Generates access + refresh JWT pair and refreshes lastSeenAt timestamp.
   */
  issueSessionTokens(account, roleOverride = null) {
    const resolvedRole = (roleOverride || account.role || 'STUDENT').toUpperCase();
    const payload = {
      userId: account._id ? account._id.toString() : account.id,
      role: resolvedRole,
    };
    const accessToken = jwtHelper.generateAccessToken(payload);
    const refreshToken = jwtHelper.generateRefreshToken(payload);
    return { accessToken, refreshToken, role: resolvedRole };
  }

  async resolveActiveAccountById(userId) {
    const accountInfo = await findAccountById(userId, { includeDevAdmin: false });
    if (!accountInfo || !accountInfo.account) {
      return { error: 'Account no longer exists.', statusCode: 404 };
    }
    const activeCheck = isAccountActive(accountInfo.account);
    if (!activeCheck.active) {
      return { error: activeCheck.reason, statusCode: 403 };
    }
    return { accountInfo };
  }
}

module.exports = new AuthService();

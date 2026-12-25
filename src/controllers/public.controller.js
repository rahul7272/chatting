const mongoose = require('mongoose');
const env = require('../config/env');
const otpService = require('../services/otp.service');
const { deleteAccountWithCleanup } = require('../services/accountDeletion.service');
const { findAccountByPhone, normalizeCanonicalPhone } = require('../utils/userLocator');
const { successResponse, errorResponse } = require('../utils/response');
const statusCodes = require('../constants/statusCodes');

const APP_DISPLAY_NAME = 'Sapta Swar Academy - Online Music Classes';
const APP_SHORT_NAME = 'Sapta Swar Academy';
const PACKAGE_ID = 'com.saptaswaracademy.app';
const SUPPORT_EMAIL = 'saptaswarofficial@gmail.com';
const SUPPORT_PHONE = '+91 91790 99793';

const renderPageLayout = ({ title, subtitle, activePath, basePrefix = '', bodyHtml }) => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title} | ${APP_SHORT_NAME}</title>
  <style>
    :root {
      --bg: #fff8f5;
      --card: #ffffff;
      --ink: #0f172a;
      --muted: #475569;
      --border: #e2e8f0;
      --crimson: #b3122d;
      --navy: #001127;
      --soft: #fef2f2;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      background: var(--bg);
      color: var(--ink);
      line-height: 1.65;
    }
    header {
      background: var(--navy);
      color: #fff;
      padding: 20px 16px;
      border-bottom: 3px solid var(--crimson);
    }
    .wrap {
      max-width: 860px;
      margin: 0 auto;
      padding: 0 16px;
    }
    .brand {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .brand-title {
      font-size: 20px;
      font-weight: 800;
      letter-spacing: -0.02em;
    }
    .brand-sub {
      font-size: 13px;
      color: #cbd5e1;
      margin-top: 2px;
    }
    nav {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
    }
    nav a {
      color: #e2e8f0;
      text-decoration: none;
      font-size: 13px;
      font-weight: 600;
      padding: 6px 12px;
      border-radius: 6px;
      border: 1px solid rgba(255,255,255,0.16);
    }
    nav a.active {
      background: var(--crimson);
      border-color: var(--crimson);
      color: #fff;
    }
    main {
      padding: 28px 0 48px;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 26px;
      box-shadow: 0 1px 3px rgba(0, 17, 39, 0.06);
      margin-bottom: 20px;
    }
    h1 {
      margin: 0 0 6px;
      font-size: 26px;
      color: var(--navy);
    }
    h2 {
      margin: 24px 0 8px;
      font-size: 18px;
      color: var(--navy);
      border-bottom: 1px solid var(--border);
      padding-bottom: 6px;
    }
    p, li {
      color: var(--muted);
      font-size: 15px;
    }
    ul { padding-left: 20px; }
    li { margin-bottom: 6px; }
    .meta {
      font-size: 13px;
      color: #64748b;
      margin-bottom: 18px;
    }
    .notice {
      background: var(--soft);
      border: 1px solid #fecaca;
      border-left: 4px solid var(--crimson);
      border-radius: 8px;
      padding: 14px 16px;
      margin: 16px 0;
      color: #7f1d1d;
      font-size: 14px;
    }
    .field { margin-bottom: 14px; }
    label {
      display: block;
      font-size: 13px;
      font-weight: 700;
      margin-bottom: 6px;
      color: var(--navy);
    }
    input, select {
      width: 100%;
      padding: 10px 12px;
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      font-size: 15px;
      background: #fff;
    }
    .btn {
      display: inline-block;
      background: var(--crimson);
      color: #fff;
      border: none;
      border-radius: 8px;
      padding: 11px 18px;
      font-size: 14px;
      font-weight: 700;
      cursor: pointer;
      text-decoration: none;
    }
    .btn-secondary {
      background: var(--navy);
    }
    .btn:disabled { opacity: 0.6; cursor: not-allowed; }
    .status-box {
      display: none;
      margin-top: 14px;
      padding: 12px 14px;
      border-radius: 8px;
      font-size: 14px;
      font-weight: 600;
    }
    .status-ok { background: #ecfdf5; border: 1px solid #a7f3d0; color: #065f46; }
    .status-err { background: #fef2f2; border: 1px solid #fecaca; color: #991b1b; }
    footer {
      text-align: center;
      font-size: 13px;
      color: #64748b;
      padding: 20px 16px 36px;
    }
  </style>
</head>
<body>
  <header>
    <div class="wrap brand">
      <div>
        <div class="brand-title">${APP_DISPLAY_NAME}</div>
        <div class="brand-sub">${subtitle} • Android Package: <code>${PACKAGE_ID}</code></div>
      </div>
      <nav>
        <a href="${basePrefix}/privacy-policy" class="${activePath === 'privacy' ? 'active' : ''}">Privacy Policy</a>
        <a href="${basePrefix}/terms" class="${activePath === 'terms' ? 'active' : ''}">Terms of Service</a>
        <a href="${basePrefix}/support" class="${activePath === 'support' ? 'active' : ''}">Help &amp; Support</a>
        <a href="${basePrefix}/delete-account" class="${activePath === 'delete' ? 'active' : ''}">Delete Account</a>
      </nav>
    </div>
  </header>
  <main class="wrap">
    ${bodyHtml}
  </main>
  <footer>
    &copy; ${new Date().getFullYear()} ${APP_SHORT_NAME}. Support: <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>
  </footer>
</body>
</html>`;

const getPrivacyPolicyPage = (req, res) => {
  const basePrefix = req.baseUrl === '/api/v1/public' ? '/api/v1/public' : '';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(200).send(
    renderPageLayout({
      title: 'Privacy Policy',
      subtitle: 'Official Data & Privacy Disclosure',
      activePath: 'privacy',
      basePrefix,
      bodyHtml: `
      <div class="card">
        <h1>Privacy Policy</h1>
        <div class="meta">Effective Date: December 25, 2026 • Developer: ${APP_SHORT_NAME} • App: ${APP_DISPLAY_NAME} (<code>${PACKAGE_ID}</code>)</div>
        <p>${APP_SHORT_NAME} respects your privacy and is committed to protecting personal data collected through our mobile app and academy portal.</p>

        <h2>1. Information We Collect</h2>
        <ul>
          <li><strong>Account &amp; Profile Details:</strong> Full name, mobile phone number, email address, city/state, optional guardian name (for minor students), and optional profile picture.</li>
          <li><strong>Learning &amp; Batch Records:</strong> Enrolled music courses/batches, class schedules, attendance history, class topics, credit wallet balances, fee tax invoices, and teacher feedback ratings.</li>
          <li><strong>Batch Communications &amp; Media:</strong> Text messages, study PDFs/documents, audio practice clips, and voice notes you voluntarily upload in your assigned class batches.</li>
          <li><strong>Device &amp; Push Notification Identifiers:</strong> Firebase Cloud Messaging (FCM) device tokens used solely to deliver class reminders, batch messages, and academy announcements.</li>
        </ul>

        <h2>2. Device Permissions Usage</h2>
        <ul>
          <li><strong>Camera &amp; Photos / Files:</strong> Requested only when you choose to upload a profile picture, practice photo/video, or study material.</li>
          <li><strong>Microphone:</strong> Requested only when recording a voice message or audio practice clip in batch chat.</li>
          <li><strong>Notifications &amp; Scheduled Timers:</strong> Used to alert students and teachers before scheduled live classes and post academy notices.</li>
          <li><strong>Location Data:</strong> We do <strong>not</strong> collect background or GPS location tracking from your device.</li>
        </ul>

        <h2>3. How We Use and Share Data</h2>
        <ul>
          <li>We do not sell, rent, or trade user personal data to third parties or advertisers.</li>
          <li>Authentication and push delivery rely on trusted infrastructure providers including Google Sign-In / Firebase Authentication and Firebase Cloud Messaging, transmitted strictly over encrypted HTTPS/WSS connections.</li>
          <li>Authorized academy administrators and assigned batch faculty can view batch roster names, attendance, and submitted assignments strictly for academic instruction.</li>
        </ul>

        <h2>4. Data Retention &amp; Account Deletion</h2>
        <p>You may permanently delete your account and associated profile, group memberships, credit/rating history, and device tokens at any time:</p>
        <ul>
          <li><strong>In the App:</strong> Open <strong>Settings &rarr; Delete Account</strong> and type <code>DELETE</code> to confirm.</li>
          <li><strong>On the Web:</strong> Visit our <a href="${basePrefix}/delete-account">Account Deletion Portal</a> or email <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a> from your registered email address.</li>
        </ul>
        <p>Where required by GST/tax law, issued tax invoice numbers and anonymized ledger amounts may be retained without personal phone or email details.</p>

        <h2>5. Contact Us</h2>
        <p>For privacy questions, guardian requests, or data access inquiries, contact:<br/>
        Email: <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a> &bull; Phone: ${SUPPORT_PHONE}</p>
      </div>`,
    })
  );
};

const getTermsPage = (req, res) => {
  const basePrefix = req.baseUrl === '/api/v1/public' ? '/api/v1/public' : '';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(200).send(
    renderPageLayout({
      title: 'Terms of Service',
      subtitle: 'Academy Usage Terms & Code of Conduct',
      activePath: 'terms',
      basePrefix,
      bodyHtml: `
      <div class="card">
        <h1>Terms of Service</h1>
        <div class="meta">Effective Date: December 25, 2026 • ${APP_DISPLAY_NAME}</div>
        <p>By signing in or using ${APP_SHORT_NAME}, you agree to these Terms of Service.</p>
        <h2>1. Authorized Access</h2>
        <ul>
          <li>Student and Faculty accounts are intended exclusively for active learners, parents/guardians, and academy teachers.</li>
          <li>Faculty access requires administrator approval. Unauthorized access or impersonation is strictly prohibited.</li>
        </ul>
        <h2>2. Class Credits, Attendance &amp; Billing</h2>
        <ul>
          <li>Class credits are managed according to academy enrollment plans and deducted per attended or unexcused missed session as defined by academy policy.</li>
          <li>Approved leave requests marked before/during attendance do not deduct class credits.</li>
        </ul>
        <h2>3. Community Conduct &amp; Content</h2>
        <ul>
          <li>Batch chats, notes, and class recordings are solely for music instruction and may not be redistributed publicly without permission.</li>
          <li>Administrators may mute, pause batches, or deactivate accounts that violate academy conduct guidelines.</li>
        </ul>
        <h2>4. Support &amp; Termination</h2>
        <p>You may delete your account at any time via <strong>Settings &rarr; Delete Account</strong> or <a href="${basePrefix}/delete-account">${basePrefix}/delete-account</a>. Questions? Reach us at <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>
      </div>`,
    })
  );
};

const getSupportPage = (req, res) => {
  const basePrefix = req.baseUrl === '/api/v1/public' ? '/api/v1/public' : '';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(200).send(
    renderPageLayout({
      title: 'Help Center & Support',
      subtitle: 'Student & Faculty Assistance',
      activePath: 'support',
      basePrefix,
      bodyHtml: `
      <div class="card">
        <h1>Help Center &amp; Support</h1>
        <div class="meta">${APP_DISPLAY_NAME} &bull; Email: <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a> &bull; Phone: ${SUPPORT_PHONE}</div>
        <h2>Frequently Asked Questions</h2>
        <ul>
          <li><strong>How do I join a live class?</strong> Open the <em>Schedule</em> or <em>Batches</em> tab and tap your scheduled class card to launch your batch Google Meet session.</li>
          <li><strong>How do class credits work?</strong> 1 Credit equals 1 scheduled class session. View live balances, attendance deductions, and GST Tax Invoices inside <em>Credits &amp; Bills</em>.</li>
          <li><strong>My faculty account shows pending approval:</strong> New teacher registrations require academy admin verification before login is enabled.</li>
          <li><strong>How do I delete my account?</strong> Open <strong>Settings &rarr; Delete Account</strong> in the app or submit a request on our <a href="${basePrefix}/delete-account">Account Deletion page</a>.</li>
        </ul>
        <p><a class="btn" href="mailto:${SUPPORT_EMAIL}?subject=Sapta%20Swar%20Academy%20Support">Email Academy Support</a></p>
      </div>`,
    })
  );
};

const getDeleteAccountPage = (req, res) => {
  const basePrefix = req.baseUrl === '/api/v1/public' ? '/api/v1/public' : '';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(200).send(
    renderPageLayout({
      title: 'Delete Your Account',
      subtitle: 'Account & Personal Data Deletion Request',
      activePath: 'delete',
      basePrefix,
      bodyHtml: `
      <div class="card">
        <h1>Delete Account &amp; Personal Data</h1>
        <div class="meta">Applies to: ${APP_DISPLAY_NAME} (<code>${PACKAGE_ID}</code>)</div>
        <div class="notice">
          <strong>Permanent Action:</strong> Deleting your account permanently removes your user profile, login credentials, push notification tokens, group/batch memberships, class progress, certificates, and credit ledger history. Anonymized statutory tax invoice numbers may be retained without your phone or email where required by law.
        </div>

        <h2>Option 1: Delete Immediately Inside the Mobile App</h2>
        <ul>
          <li>Sign in to <strong>${APP_SHORT_NAME}</strong> on Android or iOS.</li>
          <li>Open your <strong>Profile menu &rarr; App Settings &rarr; Delete Account</strong>.</li>
          <li>Type <code>DELETE</code> and tap <strong>Delete My Account Permanently</strong>.</li>
        </ul>

        <h2>Option 2: Request Deletion Online via Registered Phone OTP</h2>
        <div class="field">
          <label for="delPhone">Registered 10-Digit Mobile Number</label>
          <input id="delPhone" type="tel" maxlength="14" placeholder="e.g. 9876543210" />
        </div>
        <button id="sendOtpBtn" class="btn btn-secondary" type="button">Send Deletion Verification OTP</button>

        <div id="confirmSection" style="display:none; margin-top: 18px; padding-top: 16px; border-top: 1px solid #e2e8f0;">
          <div class="field">
            <label for="delOtp">6-Digit Verification OTP</label>
            <input id="delOtp" type="text" maxlength="6" placeholder="Enter 6-digit OTP" />
          </div>
          <div class="field">
            <label for="delConfirm">Type DELETE to Confirm</label>
            <input id="delConfirm" type="text" placeholder="DELETE" />
          </div>
          <button id="confirmDeleteBtn" class="btn" type="button">Permanently Delete My Account</button>
        </div>

        <div id="statusBox" class="status-box"></div>

        <h2>Option 3: Google Sign-In / Email Deletion Support</h2>
        <p>If you signed in only with Google or no longer have access to your registered phone number, email <a href="mailto:${SUPPORT_EMAIL}?subject=Account%20Deletion%20Request%20-${PACKAGE_ID}&body=Please%20permanently%20delete%20my%20Sapta%20Swar%20Academy%20account%20registered%20with%20email%2Fphone%3A%20">${SUPPORT_EMAIL}</a> from your registered email address and our team will erase your data within 72 hours.</p>
      </div>
      <script src="${basePrefix}/delete-account.js" defer></script>`,
    })
  );
};

const getDeleteAccountScript = (req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  return res.status(200).send(`
document.addEventListener('DOMContentLoaded', function () {
  var phoneEl = document.getElementById('delPhone');
  var otpEl = document.getElementById('delOtp');
  var confirmEl = document.getElementById('delConfirm');
  var sendBtn = document.getElementById('sendOtpBtn');
  var delBtn = document.getElementById('confirmDeleteBtn');
  var confirmSec = document.getElementById('confirmSection');
  var statusBox = document.getElementById('statusBox');

  function showStatus(msg, isOk) {
    statusBox.textContent = msg;
    statusBox.className = 'status-box ' + (isOk ? 'status-ok' : 'status-err');
    statusBox.style.display = 'block';
  }

  if (sendBtn) {
    sendBtn.addEventListener('click', async function () {
      var phone = (phoneEl.value || '').trim();
      if (!phone) {
        showStatus('Please enter your registered mobile number.', false);
        return;
      }
      sendBtn.disabled = true;
      try {
        var res = await fetch('/api/v1/public/delete-account/request-otp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phoneNumber: phone })
        });
        var body = await res.json();
        if (!res.ok || !body.success) {
          showStatus(body.message || 'Unable to send OTP.', false);
        } else {
          confirmSec.style.display = 'block';
          showStatus(body.message || 'Verification OTP sent.', true);
        }
      } catch (err) {
        showStatus('Network error while requesting OTP.', false);
      } finally {
        sendBtn.disabled = false;
      }
    });
  }

  if (delBtn) {
    delBtn.addEventListener('click', async function () {
      var phone = (phoneEl.value || '').trim();
      var otp = (otpEl.value || '').trim();
      var confirmText = (confirmEl.value || '').trim();
      if (confirmText.toUpperCase() !== 'DELETE') {
        showStatus('Please type DELETE in uppercase to confirm.', false);
        return;
      }
      delBtn.disabled = true;
      try {
        var res = await fetch('/api/v1/public/delete-account/confirm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phoneNumber: phone, otp: otp, confirmation: confirmText })
        });
        var body = await res.json();
        if (!res.ok || !body.success) {
          showStatus(body.message || 'Verification failed.', false);
        } else {
          confirmSec.style.display = 'none';
          showStatus('Your Sapta Swar Academy account has been permanently deleted.', true);
        }
      } catch (err) {
        showStatus('Network error while confirming deletion.', false);
      } finally {
        delBtn.disabled = false;
      }
    });
  }
});
`);
};

const requestWebDeleteOtp = async (req, res, next) => {
  try {
    const cleanPhone = String(req.body?.phoneNumber || req.body?.phone || '').trim();
    const canonical = normalizeCanonicalPhone(cleanPhone);
    if (!canonical || canonical.length < 10) {
      return errorResponse(res, 'Please enter a valid 10-digit mobile number.', statusCodes.BAD_REQUEST);
    }

    const accountInfo =
      (await findAccountByPhone(cleanPhone, 'STUDENT')) ||
      (await findAccountByPhone(cleanPhone, 'TEACHER'));

    if (!accountInfo || !accountInfo.account) {
      // Return generic message or NOT_FOUND cleanly
      return errorResponse(
        res,
        'No active Student or Teacher account was found for that mobile number.',
        statusCodes.NOT_FOUND
      );
    }

    try {
      const dispatch = await otpService.createAndDispatchOtp({
        phoneNumber: cleanPhone,
        role: 'ACCOUNT_DELETE',
      });
      return successResponse(
        res,
        {
          sent: true,
          expiresInSeconds: dispatch.expiresInSeconds,
          resendCooldownSeconds: dispatch.resendCooldownSeconds,
        },
        'Verification code sent to your registered mobile number.'
      );
    } catch (otpErr) {
      if (otpErr.statusCode) {
        return errorResponse(res, otpErr.message, otpErr.statusCode);
      }
      if (env.isProduction && !env.auth.smsWebhookUrl) {
        return errorResponse(
          res,
          `Automated web SMS OTP is not enabled. Delete immediately inside the mobile app (Settings -> Delete Account) or email ${SUPPORT_EMAIL}.`,
          statusCodes.BAD_REQUEST
        );
      }
      throw otpErr;
    }
  } catch (err) {
    next(err);
  }
};

const confirmWebDeleteAccount = async (req, res, next) => {
  try {
    const cleanPhone = String(req.body?.phoneNumber || req.body?.phone || '').trim();
    const otp = req.body?.otp;
    const firebaseIdToken = req.body?.firebaseIdToken;
    const confirmation = String(req.body?.confirmation || '').trim().toUpperCase();

    if (confirmation !== 'DELETE') {
      return errorResponse(res, 'Please type DELETE to confirm permanent account deletion.', statusCodes.BAD_REQUEST);
    }

    await otpService.verifyOtpChallenge({
      phoneNumber: cleanPhone,
      role: 'ACCOUNT_DELETE',
      otp,
      firebaseIdToken,
    });

    const accountInfo =
      (await findAccountByPhone(cleanPhone, 'STUDENT')) ||
      (await findAccountByPhone(cleanPhone, 'TEACHER'));

    if (!accountInfo || !accountInfo.account) {
      return errorResponse(res, 'Account not found or already deleted.', statusCodes.NOT_FOUND);
    }

    const result = await deleteAccountWithCleanup({
      accountInfo,
      actorId: accountInfo.account._id.toString(),
      action: 'WEB_SELF_ACCOUNT_DELETED',
      req,
    });

    return successResponse(res, result, 'Your account and personal data have been permanently deleted.');
  } catch (err) {
    if (err.statusCode) {
      return errorResponse(res, err.message, err.statusCode);
    }
    next(err);
  }
};

module.exports = {
  getPrivacyPolicyPage,
  getTermsPage,
  getSupportPage,
  getDeleteAccountPage,
  getDeleteAccountScript,
  requestWebDeleteOtp,
  confirmWebDeleteAccount,
};

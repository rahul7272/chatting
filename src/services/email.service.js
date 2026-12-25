const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const mongoose = require('mongoose');
const env = require('../config/env');
const SmtpConfig = require('../models/SmtpConfig');
const { decryptSecret } = require('../utils/secretCrypto');
const statusCodes = require('../constants/statusCodes');

let cachedTransporter = null;
let cachedSignature = '';

function loadNodemailer() {
  try {
    return require('nodemailer');
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') {
      return null;
    }
    throw err;
  }
}

function invalidateTransporterCache() {
  if (cachedTransporter && typeof cachedTransporter.close === 'function') {
    try {
      cachedTransporter.close();
    } catch (_) {}
  }
  cachedTransporter = null;
  cachedSignature = '';
}

function escapeHtml(raw) {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildConfigSignature(cfg) {
  return JSON.stringify({
    host: cfg.host,
    port: Number(cfg.port),
    secure: Boolean(cfg.secure),
    username: cfg.username,
    passwordLen: (cfg.password || '').length,
    passwordTail: (cfg.password || '').slice(-4),
    fromEmail: cfg.fromEmail,
  });
}

function isUsableSmtpConfig(cfg) {
  return Boolean(
    cfg &&
      cfg.enabled !== false &&
      String(cfg.host || '').trim() &&
      Number(cfg.port) > 0 &&
      String(cfg.username || '').trim() &&
      String(cfg.password || '')
  );
}

/**
 * Resolves runtime SMTP configuration: MongoDB singleton takes priority over .env fallback.
 */
async function resolveRuntimeSmtpConfig() {
  let dbDoc = null;
  if (mongoose.connection.readyState === 1) {
    dbDoc = await SmtpConfig.getSingleton();
  }

  if (dbDoc) {
    const decryptedPassword = decryptSecret({
      encrypted: dbDoc.passwordEncrypted,
      iv: dbDoc.passwordIv,
      tag: dbDoc.passwordTag,
    });
    const dbCfg = {
      source: 'database',
      enabled: dbDoc.enabled !== false,
      host: String(dbDoc.host || '').trim(),
      port: Number(dbDoc.port) || 587,
      secure: Boolean(dbDoc.secure),
      username: String(dbDoc.username || '').trim(),
      password: decryptedPassword,
      fromName: String(dbDoc.fromName || 'Sapta Swar Academy').trim(),
      fromEmail: String(dbDoc.fromEmail || dbDoc.username || '').trim(),
      replyTo: String(dbDoc.replyTo || '').trim(),
      otpSubjectPrefix: String(dbDoc.otpSubjectPrefix || 'Sapta Swar Academy').trim(),
    };
    if (isUsableSmtpConfig(dbCfg)) {
      return dbCfg;
    }
    // If admin explicitly disabled DB SMTP, do NOT silently send unless .env fallback exists & DB wasn't explicitly disabled
    if (dbDoc.enabled === false) {
      return { source: 'disabled', enabled: false };
    }
  }

  const envCfg = {
    source: 'environment',
    enabled: true,
    host: String(env.smtp?.host || '').trim(),
    port: Number(env.smtp?.port) || 587,
    secure: Boolean(env.smtp?.secure),
    username: String(env.smtp?.username || '').trim(),
    password: String(env.smtp?.password || ''),
    fromName: String(env.smtp?.fromName || 'Sapta Swar Academy').trim(),
    fromEmail: String(env.smtp?.fromEmail || env.smtp?.username || '').trim(),
    replyTo: String(env.smtp?.replyTo || '').trim(),
    otpSubjectPrefix: 'Sapta Swar Academy',
  };

  if (isUsableSmtpConfig(envCfg)) {
    return envCfg;
  }

  return { source: 'unconfigured', enabled: false };
}

function getOrCreateTransporter(nodemailer, cfg) {
  const sig = buildConfigSignature(cfg);
  if (cachedTransporter && cachedSignature === sig) {
    return cachedTransporter;
  }
  invalidateTransporterCache();
  cachedTransporter = nodemailer.createTransport({
    host: cfg.host,
    port: Number(cfg.port),
    secure: Boolean(cfg.secure),
    auth: {
      user: cfg.username,
      pass: cfg.password,
    },
    connectionTimeout: 12000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });
  cachedSignature = sig;
  return cachedTransporter;
}

function buildFreshTransporter(nodemailer, cfg) {
  return nodemailer.createTransport({
    host: cfg.host,
    port: Number(cfg.port),
    secure: Boolean(cfg.secure),
    auth: {
      user: cfg.username,
      pass: cfg.password,
    },
    connectionTimeout: 12000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });
}

function chunkBase64(text) {
  const b64 = Buffer.from(String(text || ''), 'utf8').toString('base64');
  return b64.match(/.{1,76}/g)?.join('\r\n') || '';
}

function encodeMimeWord(text) {
  const clean = String(text || '');
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function createSmtpLineReader(initialSocket) {
  let socket = initialSocket;
  let buffer = '';
  let closed = false;
  let pendingResolve = null;
  let pendingReject = null;

  const tryFlushResponse = () => {
    if (!pendingResolve) return;
    const rawLines = buffer.split('\n');
    const completeCount = rawLines.length - 1;
    if (completeCount <= 0) return;

    let endIdx = -1;
    let lastCode = 0;
    const collected = [];

    for (let i = 0; i < completeCount; i++) {
      const line = rawLines[i].replace(/\r$/, '');
      collected.push(line);
      const match = /^(\d{3})([ -])/.exec(line);
      if (match) {
        lastCode = Number(match[1]);
        if (match[2] === ' ') {
          endIdx = i;
          break;
        }
      } else if (line.length > 0 && /^\d{3}$/.test(line.trim())) {
        lastCode = Number(line.trim());
        endIdx = i;
        break;
      }
    }

    if (endIdx !== -1) {
      let consumedLength = 0;
      for (let i = 0; i <= endIdx; i++) {
        consumedLength += rawLines[i].length + 1;
      }
      buffer = buffer.slice(consumedLength);
      const resolve = pendingResolve;
      pendingResolve = null;
      pendingReject = null;
      resolve({ code: lastCode, lines: collected, raw: collected.join('\n') });
    }
  };

  const onData = (chunk) => {
    buffer += chunk.toString('utf8');
    tryFlushResponse();
  };

  const onError = (err) => {
    closed = true;
    if (pendingReject) {
      const rej = pendingReject;
      pendingResolve = null;
      pendingReject = null;
      rej(err);
    }
  };

  const onClose = () => {
    closed = true;
    if (pendingReject) {
      const rej = pendingReject;
      pendingResolve = null;
      pendingReject = null;
      rej(new Error('SMTP connection closed unexpectedly.'));
    }
  };

  const attachSocket = (nextSocket) => {
    if (socket) {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    }
    socket = nextSocket;
    buffer = '';
    closed = false;
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  };

  attachSocket(initialSocket);

  return {
    attachSocket,
    readResponse: () => {
      if (closed) return Promise.reject(new Error('SMTP socket is closed.'));
      return new Promise((resolve, reject) => {
        pendingResolve = resolve;
        pendingReject = reject;
        tryFlushResponse();
      });
    },
    sendCommand: async (cmd, expectedCodes) => {
      if (closed) throw new Error('SMTP socket is closed.');
      const promise = new Promise((resolve, reject) => {
        pendingResolve = resolve;
        pendingReject = reject;
      });
      socket.write(`${cmd}\r\n`);
      const res = await promise;
      const allowed = Array.isArray(expectedCodes) ? expectedCodes : [expectedCodes];
      if (!allowed.includes(res.code)) {
        throw new Error(`SMTP error ${res.code}: ${res.raw}`);
      }
      return res;
    },
  };
}

/**
 * Built-in pure Node.js (net + tls) SMTP sender used automatically if `nodemailer`
 * has not yet been installed in the runtime node_modules directory.
 */
async function sendViaBuiltInSmtp(cfg, { fromHeader, fromAddress, to, subject, text, html, replyTo }) {
  const host = cfg.host;
  const port = Number(cfg.port) || 587;
  const useImplicitTls = Boolean(cfg.secure);

  let socket = await new Promise((resolve, reject) => {
    const conn = useImplicitTls
      ? tls.connect({ host, port, servername: host }, () => resolve(conn))
      : net.connect({ host, port }, () => resolve(conn));
    conn.setTimeout(15000, () => {
      conn.destroy(new Error(`SMTP connection timed out after 15s (${host}:${port})`));
    });
    conn.once('error', reject);
  });

  const reader = createSmtpLineReader(socket);

  try {
    const greeting = await reader.readResponse();
    if (greeting.code !== 220) {
      throw new Error(`Unexpected SMTP greeting ${greeting.code}: ${greeting.raw}`);
    }

    let ehlo = await reader.sendCommand('EHLO saptaswaracademy.com', [250]);

    if (!useImplicitTls && /STARTTLS/i.test(ehlo.raw)) {
      await reader.sendCommand('STARTTLS', [220]);
      socket = await new Promise((resolve, reject) => {
        const upgraded = tls.connect(
          { socket, servername: host },
          () => resolve(upgraded)
        );
        upgraded.setTimeout(15000, () => {
          upgraded.destroy(new Error('SMTP TLS handshake timed out.'));
        });
        upgraded.once('error', reject);
      });
      reader.attachSocket(socket);
      ehlo = await reader.sendCommand('EHLO saptaswaracademy.com', [250]);
    }

    const usePlainAuth =
      !/AUTH[^\r\n]*LOGIN/i.test(ehlo.raw) && /AUTH[^\r\n]*PLAIN/i.test(ehlo.raw);

    if (usePlainAuth) {
      const token = Buffer.from(`\0${cfg.username}\0${cfg.password}`, 'utf8').toString('base64');
      await reader.sendCommand(`AUTH PLAIN ${token}`, [235]);
    } else {
      await reader.sendCommand('AUTH LOGIN', [334]);
      await reader.sendCommand(Buffer.from(cfg.username, 'utf8').toString('base64'), [334]);
      await reader.sendCommand(Buffer.from(cfg.password, 'utf8').toString('base64'), [235]);
    }

    await reader.sendCommand(`MAIL FROM:<${fromAddress}>`, [250]);
    await reader.sendCommand(`RCPT TO:<${to}>`, [250, 251]);
    await reader.sendCommand('DATA', [354]);

    const boundary = `ssa_${crypto.randomBytes(12).toString('hex')}`;
    const messageId = `<${crypto.randomUUID()}@${fromAddress.split('@')[1] || 'saptaswaracademy.com'}>`;
    const headers = [
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${messageId}`,
      `From: ${fromHeader}`,
      `To: <${to}>`,
      ...(replyTo ? [`Reply-To: <${replyTo}>`] : []),
      `Subject: ${encodeMimeWord(subject)}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
    ];

    const mimeParts = [
      ...headers,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset="utf-8"',
      'Content-Transfer-Encoding: base64',
      '',
      chunkBase64(text || ''),
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset="utf-8"',
      'Content-Transfer-Encoding: base64',
      '',
      chunkBase64(html || text || ''),
      '',
      `--${boundary}--`,
      '.',
    ].join('\r\n');

    const dataPromise = reader.readResponse();
    socket.write(`${mimeParts}\r\n`);
    const dataRes = await dataPromise;
    if (dataRes.code !== 250) {
      throw new Error(`SMTP DATA rejected (${dataRes.code}): ${dataRes.raw}`);
    }

    await reader.sendCommand('QUIT', [221, 250]).catch(() => {});

    return {
      messageId,
      accepted: [to],
    };
  } finally {
    try {
      socket.end();
      socket.destroy();
    } catch (_) {}
  }
}

async function sendMail({ to, subject, text, html, overrideConfig = null }) {
  const cfg = overrideConfig || (await resolveRuntimeSmtpConfig());
  if (!isUsableSmtpConfig(cfg)) {
    const err = new Error(
      cfg?.source === 'disabled'
        ? 'Email delivery is currently disabled in Admin Panel SMTP Settings.'
        : 'Email SMTP is not configured yet. Please configure SMTP Settings in the Admin Panel.'
    );
    err.statusCode = statusCodes.SERVICE_UNAVAILABLE;
    throw err;
  }

  const cleanAddr = (val) => String(val || '').replace(/[\r\n<>]/g, '').trim();
  const fromAddress = cleanAddr(cfg.fromEmail || cfg.username);
  const toAddress = cleanAddr(to);
  const replyToAddress = cleanAddr(cfg.replyTo);
  const safeDisplayName = cfg.fromName
    ? encodeMimeWord(cfg.fromName.replace(/["\r\n]/g, ''))
    : '';
  const fromHeader = safeDisplayName
    ? `"${safeDisplayName}" <${fromAddress}>`
    : fromAddress;

  const nodemailer = loadNodemailer();
  if (!nodemailer) {
    try {
      const info = await sendViaBuiltInSmtp(cfg, {
        fromHeader,
        fromAddress,
        to: toAddress,
        subject,
        text,
        html,
        replyTo: replyToAddress,
      });
      return {
        messageId: info.messageId,
        accepted: info.accepted || [],
        source: cfg.source || 'override',
      };
    } catch (smtpErr) {
      const wrapped = new Error(`Failed to send email via SMTP: ${smtpErr.message}`);
      wrapped.statusCode = statusCodes.SERVICE_UNAVAILABLE;
      wrapped.cause = smtpErr;
      throw wrapped;
    }
  }

  const mailOptions = {
    from: cfg.fromName
      ? `"${cfg.fromName.replace(/"/g, '')}" <${fromAddress}>`
      : fromAddress,
    to,
    subject,
    text,
    html,
  };
  if (cfg.replyTo) {
    mailOptions.replyTo = cfg.replyTo;
  }

  const transporter = overrideConfig
    ? buildFreshTransporter(nodemailer, cfg)
    : getOrCreateTransporter(nodemailer, cfg);

  try {
    const info = await transporter.sendMail(mailOptions);
    if (overrideConfig && typeof transporter.close === 'function') {
      try {
        transporter.close();
      } catch (_) {}
    }
    return {
      messageId: info.messageId,
      accepted: info.accepted || [],
      source: cfg.source || 'override',
    };
  } catch (smtpErr) {
    if (overrideConfig && typeof transporter.close === 'function') {
      try {
        transporter.close();
      } catch (_) {}
    } else {
      invalidateTransporterCache();
    }
    const wrapped = new Error(`Failed to send email via SMTP: ${smtpErr.message}`);
    wrapped.statusCode = statusCodes.SERVICE_UNAVAILABLE;
    wrapped.cause = smtpErr;
    throw wrapped;
  }
}

const PURPOSE_META = {
  EMAIL_REGISTER: {
    title: 'Verify Your Email Address',
    subtitle: 'Complete your Sapta Swar Academy account registration',
    actionLine: 'Use this one-time verification code to verify your email and create your student account:',
    subjectSuffix: 'Email Verification Code',
  },
  EMAIL_LOGIN: {
    title: 'Sign-In Verification Code',
    subtitle: 'Confirm your sign-in request to Sapta Swar Academy',
    actionLine: 'Enter this one-time verification code to sign in to your Sapta Swar Academy account:',
    subjectSuffix: 'Sign-In OTP',
  },
  PASSWORD_RESET: {
    title: 'Password Reset Verification',
    subtitle: 'Reset your Sapta Swar Academy account password',
    actionLine: 'Use this one-time verification code to verify your identity and choose a new password:',
    subjectSuffix: 'Password Reset OTP',
  },
};

function buildOtpEmailContent({ recipientName, otp, purpose, expiresMinutes = 5, prefix = 'Sapta Swar Academy' }) {
  const meta = PURPOSE_META[purpose] || PURPOSE_META.EMAIL_LOGIN;
  const safeName = escapeHtml((recipientName || 'Learner').trim());
  const safeOtp = escapeHtml(otp);
  const safePrefix = escapeHtml(prefix || 'Sapta Swar Academy');
  const subject = `${prefix || 'Sapta Swar Academy'} — ${meta.subjectSuffix} (${otp})`;

  const text = [
    `${prefix || 'Sapta Swar Academy'} - ${meta.title}`,
    '',
    `Hello ${(recipientName || 'there').trim()},`,
    '',
    meta.actionLine,
    `OTP Code: ${otp}`,
    '',
    `This code expires in ${expiresMinutes} minute${expiresMinutes === 1 ? '' : 's'}. Do not share this code with anyone.`,
    'If you did not request this, you can safely ignore this email.',
  ].join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin:0;padding:0;background-color:#FFF8F5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#14141F;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:28px 16px;background-color:#FFF8F5;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:540px;background-color:#FFFFFF;border:1px solid #E7DDD9;border-radius:16px;overflow:hidden;box-shadow:0 6px 24px rgba(20,20,31,0.06);">
          <tr>
            <td style="background:linear-gradient(135deg,#7D0A1E 0%,#B3122D 100%);padding:24px 28px;color:#FFFFFF;">
              <div style="font-size:12px;letter-spacing:1.4px;text-transform:uppercase;color:#F8D996;font-weight:700;">${safePrefix}</div>
              <h1 style="margin:6px 0 0 0;font-size:22px;line-height:1.3;font-weight:700;color:#FFFFFF;">${escapeHtml(meta.title)}</h1>
              <p style="margin:4px 0 0 0;font-size:13px;color:rgba(255,255,255,0.86);">${escapeHtml(meta.subtitle)}</p>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              <p style="margin:0 0 12px 0;font-size:15px;line-height:1.5;color:#14141F;">Namaste <strong>${safeName}</strong>,</p>
              <p style="margin:0 0 22px 0;font-size:14.5px;line-height:1.6;color:#474659;">${escapeHtml(meta.actionLine)}</p>
              <div style="margin:0 0 22px 0;padding:18px 20px;background-color:#FFF8F5;border:1.5px dashed #B3122D;border-radius:12px;text-align:center;">
                <div style="font-size:11px;text-transform:uppercase;letter-spacing:1.5px;color:#7D0A1E;font-weight:700;margin-bottom:6px;">One-Time Verification Code</div>
                <div style="font-size:34px;font-weight:800;letter-spacing:10px;color:#B3122D;font-family:'Courier New',Courier,monospace;">${safeOtp}</div>
              </div>
              <p style="margin:0 0 10px 0;font-size:13px;line-height:1.5;color:#474659;">
                This code stays valid for <strong>${expiresMinutes} minute${expiresMinutes === 1 ? '' : 's'}</strong>. Never share it with anyone, including academy staff.
              </p>
              <p style="margin:0;font-size:12.5px;line-height:1.5;color:#6E6B7B;">
                Didn't request this verification? You can safely ignore this message.
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 28px;background-color:#FAF6F4;border-top:1px solid #EFE7E3;font-size:12px;color:#6E6B7B;text-align:center;">
              ${safePrefix} &bull; Online Classical Music Classes
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject, text, html };
}

async function sendOtpEmail({ toEmail, recipientName, otp, purpose, expiresMinutes = 5 }) {
  const cfg = await resolveRuntimeSmtpConfig();

  if (!isUsableSmtpConfig(cfg)) {
    if (env.auth?.allowDevConsoleEmailOtp && !env.isProduction) {
      console.log(
        `[EmailOTP DEV CONSOLE] Purpose=${purpose} To=${toEmail} OTP=${otp} (valid ${expiresMinutes}m)`
      );
      return { deliveredVia: 'dev_console', toEmail };
    }
    const err = new Error(
      cfg?.source === 'disabled'
        ? 'Email delivery is disabled in Admin Panel SMTP Settings.'
        : 'Email SMTP is not configured yet. Please configure SMTP Settings in the Admin Panel.'
    );
    err.statusCode = statusCodes.SERVICE_UNAVAILABLE;
    throw err;
  }

  const content = buildOtpEmailContent({
    recipientName,
    otp,
    purpose,
    expiresMinutes,
    prefix: cfg.otpSubjectPrefix || cfg.fromName || 'Sapta Swar Academy',
  });

  const result = await sendMail({
    to: toEmail,
    subject: content.subject,
    text: content.text,
    html: content.html,
  });

  return {
    deliveredVia: 'smtp',
    toEmail,
    messageId: result.messageId,
  };
}

async function sendTestEmail({ toEmail, testByName = 'Admin', overrideConfig = null }) {
  const cfg = overrideConfig || (await resolveRuntimeSmtpConfig());
  const nowStr = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
  const prefix = cfg?.otpSubjectPrefix || cfg?.fromName || 'Sapta Swar Academy';
  const subject = `${prefix} — SMTP Test Email`;
  const text = [
    `${prefix} - SMTP Configuration Verified`,
    '',
    `Tested by: ${testByName}`,
    `Server: ${cfg.host}:${cfg.port} (${cfg.secure ? 'SSL/TLS' : 'STARTTLS'})`,
    `Sender: ${cfg.fromName} <${cfg.fromEmail || cfg.username}>`,
    `Timestamp (IST): ${nowStr}`,
  ].join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:24px;background-color:#FFF8F5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#14141F;">
  <div style="max-width:520px;margin:0 auto;background:#FFFFFF;border:1px solid #E7DDD9;border-radius:14px;overflow:hidden;">
    <div style="background:linear-gradient(135deg,#7D0A1E,#B3122D);padding:20px 24px;color:#FFFFFF;">
      <div style="font-size:11px;letter-spacing:1.2px;text-transform:uppercase;color:#F8D996;font-weight:700;">SMTP Diagnostic</div>
      <h2 style="margin:4px 0 0 0;font-size:20px;">Email Delivery Working</h2>
    </div>
    <div style="padding:22px 24px;font-size:14px;line-height:1.6;color:#333;">
      <p style="margin:0 0 12px 0;">Your SMTP settings for <strong>${escapeHtml(prefix)}</strong> delivered this test email successfully.</p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="6" style="background:#FFF8F5;border-radius:10px;border:1px solid #EFE7E3;font-size:13px;">
        <tr><td style="color:#6E6B7B;width:120px;">SMTP Host</td><td><strong>${escapeHtml(cfg.host)}:${Number(cfg.port)}</strong></td></tr>
        <tr><td style="color:#6E6B7B;">Security</td><td>${cfg.secure ? 'SSL / TLS' : 'STARTTLS'}</td></tr>
        <tr><td style="color:#6E6B7B;">Sender</td><td>${escapeHtml(cfg.fromName)} &lt;${escapeHtml(cfg.fromEmail || cfg.username)}&gt;</td></tr>
        <tr><td style="color:#6E6B7B;">Triggered By</td><td>${escapeHtml(testByName)}</td></tr>
        <tr><td style="color:#6E6B7B;">Time (IST)</td><td>${escapeHtml(nowStr)}</td></tr>
      </table>
    </div>
  </div>
</body>
</html>`;

  return sendMail({
    to: toEmail,
    subject,
    text,
    html,
    overrideConfig: cfg,
  });
}

module.exports = {
  invalidateTransporterCache,
  resolveRuntimeSmtpConfig,
  sendMail,
  sendOtpEmail,
  sendTestEmail,
  buildOtpEmailContent,
  isUsableSmtpConfig,
};

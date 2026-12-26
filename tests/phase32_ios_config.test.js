const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const Module = require('node:module');

test('app /version returns platform-aware App Store URL for iOS and Play Store URL for Android, and FirebaseConfig exposes ios.clientId', async () => {
  const FirebaseConfig = require('../src/models/FirebaseConfig');
  const pubJson = FirebaseConfig.toPublicClientJson({
    clientConfig: {
      projectId: 'saptaswaracademy-99877',
      messagingSenderId: '221363202687',
      ios: {
        apiKey: 'ios-key',
        appId: '1:221363202687:ios:111111',
        bundleId: 'com.saptaswaracademy.app',
        clientId: '221363202687-ios.apps.googleusercontent.com',
      },
    },
  });

  assert.equal(pubJson.configured, true);
  assert.equal(pubJson.clientConfig.ios.bundleId, 'com.saptaswaracademy.app');
  assert.equal(
    pubJson.clientConfig.ios.clientId,
    '221363202687-ios.apps.googleusercontent.com'
  );

  const routePath = require.resolve('../src/routes/app.routes');
  const originalLoad = Module._load;
  delete require.cache[routePath];

  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === routePath && request === '../controllers/firebaseConfig.controller') {
      return { getPublicClientConfig: (_req, res) => res.json({ ok: true }) };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  let server;
  try {
    const appRouter = require('../src/routes/app.routes');
    const app = express();
    app.use('/api/v1/app', appRouter);

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const iosRes = await fetch(`http://127.0.0.1:${port}/api/v1/app/version?version=1.0.0&platform=ios`);
    const iosBody = await iosRes.json();
    assert.equal(iosRes.status, 200);
    assert.match(iosBody.data.storeUrl, /apps\.apple\.com/);

    const androidRes = await fetch(`http://127.0.0.1:${port}/api/v1/app/version?version=1.0.0&platform=android`);
    const androidBody = await androidRes.json();
    assert.equal(androidRes.status, 200);
    assert.match(androidBody.data.storeUrl, /play\.google\.com/);
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    Module._load = originalLoad;
    delete require.cache[routePath];
  }
});

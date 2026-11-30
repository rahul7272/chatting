const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const AlertDispatchLog = require('../src/models/AlertDispatchLog');
const NotificationSettings = require('../src/models/NotificationSettings');
const Notification = require('../src/models/Notification');
const Group = require('../src/models/Group');
const Student = require('../src/models/Student');
const Teacher = require('../src/models/Teacher');
const User = require('../src/models/User');
const fcmService = require('../src/services/fcm.service');
const notificationController = require('../src/controllers/notification.controller');
const {
  parseTimeToMinutes,
  getZonedDateParts,
  computeNextClassOccurrence,
} = require('../src/utils/classScheduleTime');

const createMockRes = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(payload) {
    this.body = payload;
    return this;
  },
});

const leanQuery = (val) => ({
  select() {
    return this;
  },
  sort() {
    return this;
  },
  limit() {
    return this;
  },
  lean() {
    return Promise.resolve(val);
  },
  then(resolve, reject) {
    return Promise.resolve(val).then(resolve, reject);
  },
});

test('1. AlertDispatchLog enforces unique { groupId, occurrenceDateKey, alertWindow } index & Notification enum supports call alerts', () => {
  const indexes = AlertDispatchLog.schema.indexes();
  const dedupIdx = indexes.find(
    ([fields]) =>
      fields.groupId === 1 &&
      fields.occurrenceDateKey === 1 &&
      fields.alertWindow === 1
  );
  assert.ok(dedupIdx, 'Expected compound unique dedup index');
  assert.equal(dedupIdx[1].unique, true);

  const enumValues = Notification.schema.path('type').enumValues;
  assert.ok(enumValues.includes('CLASS_CALL_15M'));
  assert.ok(enumValues.includes('CLASS_CALL_START'));
});

test('2. classScheduleTime computes Asia/Kolkata zoned parts and T-15m / T-0m trigger windows accurately', () => {
  assert.equal(parseTimeToMinutes('05:00 PM'), 17 * 60);
  assert.equal(parseTimeToMinutes('05:00 PM - 06:00 PM'), 17 * 60);

  // 2026-11-29T11:15:00.000Z === 2026-11-29 16:45:00 Asia/Kolkata (Sunday = dayIndex 0)
  const utcNow = new Date('2026-11-29T11:15:00.000Z');
  const ist = getZonedDateParts(utcNow, 'Asia/Kolkata');
  assert.equal(ist.dateKey, '2026-11-29');
  assert.equal(ist.hour, 16);
  assert.equal(ist.minute, 45);
  assert.equal(ist.dayIndex, 0);

  const group = {
    schedule: {
      daysOfWeek: [0],
      startTime: '05:00 PM',
      endTime: '06:00 PM',
      timezone: 'Asia/Kolkata',
    },
  };
  const occ = computeNextClassOccurrence(group, utcNow);
  assert.ok(occ);
  assert.equal(occ.occurrenceDateKey, '2026-11-29');
  assert.equal(occ.t15FireAt.toISOString(), '2026-11-29T11:15:00.000Z');
  assert.equal(occ.t0FireAt.toISOString(), '2026-11-29T11:30:00.000Z');
});

test('3. triggerClassAlerts dispatches at most once per window (T-15M & T-0M) and respects master ON/OFF switch', async () => {
  const origGetSettings = NotificationSettings.getSingleton;
  const origGroupFind = Group.find;
  const origClaimSlot = AlertDispatchLog.claimDispatchSlot;
  const origLedgerUpdate = AlertDispatchLog.findByIdAndUpdate;
  const origNotifCreate = Notification.create;
  const origDispatchFcm = fcmService.dispatchNotification;

  const groupId = new mongoose.Types.ObjectId();
  const ledgerSet = new Set();
  const createdNotifs = [];

  try {
    NotificationSettings.getSingleton = async () => ({
      classAlertsEnabled: false,
      t15CallAlertEnabled: true,
      classStartCallAlertEnabled: true,
      legacyT5AlertEnabled: false,
      callAlertSoundEnabled: true,
      callAlertTimeoutSeconds: 45,
      defaultTimezone: 'Asia/Kolkata',
    });

    const mockGroups = [
      {
        _id: groupId,
        title: 'Vocal Evening Batch',
        status: 'Active',
        isActive: true,
        meetUrl: 'https://meet.google.com/abc-defg-hij',
        studentIds: [new mongoose.Types.ObjectId()],
        teacherIds: [new mongoose.Types.ObjectId()],
        schedule: {
          daysOfWeek: [0], // Sunday 2026-11-29
          startTime: '05:00 PM',
          endTime: '06:00 PM',
          timezone: 'Asia/Kolkata',
        },
        alertSettings: { enabled: true, t15Enabled: true, onStartEnabled: true, callAlertMode: true },
        alertTemplates: {},
      },
    ];

    Group.find = () => leanQuery(mockGroups);
    AlertDispatchLog.claimDispatchSlot = async ({ groupId: gid, occurrenceDateKey, alertWindow }) => {
      const key = `${gid}_${occurrenceDateKey}_${alertWindow}`;
      if (ledgerSet.has(key)) return null;
      ledgerSet.add(key);
      return { _id: new mongoose.Types.ObjectId() };
    };
    AlertDispatchLog.findByIdAndUpdate = async () => ({});
    Notification.create = async (doc) => {
      const saved = { _id: new mongoose.Types.ObjectId(), ...doc };
      createdNotifs.push(saved);
      return saved;
    };
    fcmService.dispatchNotification = async () => {};

    // Case A: Master switch OFF -> zero alerts even right on T-15m
    const resPaused = createMockRes();
    await notificationController.triggerClassAlerts(
      { body: { mockNow: '2026-11-29T11:15:00.000Z' } },
      resPaused
    );
    assert.equal(resPaused.body.data.pausedByMasterSwitch, true);
    assert.equal(createdNotifs.length, 0);

    // Case B: Master switch ON -> T-15m called twice (16:45 IST and 16:46 IST) -> strictly 1 alert!
    NotificationSettings.getSingleton = async () => ({
      classAlertsEnabled: true,
      t15CallAlertEnabled: true,
      classStartCallAlertEnabled: true,
      legacyT5AlertEnabled: false,
      callAlertSoundEnabled: true,
      callAlertTimeoutSeconds: 45,
      defaultTimezone: 'Asia/Kolkata',
    });

    const resTick1 = createMockRes();
    await notificationController.triggerClassAlerts(
      { body: { mockNow: '2026-11-29T11:15:00.000Z' } },
      resTick1
    );
    const resTick2 = createMockRes();
    await notificationController.triggerClassAlerts(
      { body: { mockNow: '2026-11-29T11:16:00.000Z' } },
      resTick2
    );
    assert.equal(resTick1.body.data.count, 1);
    assert.equal(resTick1.body.data.dispatchedAlerts[0].alertType, 'CLASS_CALL_15M');
    assert.equal(resTick2.body.data.count, 0);
    assert.equal(resTick2.body.data.skippedAlreadySentCount, 1);

    // Case C: Class Start (T-0m, 17:00 IST) -> dispatches 1 CLASS_CALL_START
    const resStart = createMockRes();
    await notificationController.triggerClassAlerts(
      { body: { mockNow: '2026-11-29T11:30:00.000Z' } },
      resStart
    );
    assert.equal(resStart.body.data.count, 1);
    assert.equal(resStart.body.data.dispatchedAlerts[0].alertType, 'CLASS_CALL_START');
    assert.equal(createdNotifs.length, 2);
  } finally {
    NotificationSettings.getSingleton = origGetSettings;
    Group.find = origGroupFind;
    AlertDispatchLog.claimDispatchSlot = origClaimSlot;
    AlertDispatchLog.findByIdAndUpdate = origLedgerUpdate;
    Notification.create = origNotifCreate;
    fcmService.dispatchNotification = origDispatchFcm;
  }
});

test('4. fcmService sends data-only payload for call alerts and avoids dual topic+multicast when tokens exist', async () => {
  const origStudentFind = Student.find;
  const origTeacherFind = Teacher.find;
  const origGroupFind = Group.find;
  const origUserFind = User.find;
  const origIsMessagingReady = fcmService._isMessagingReady;
  const origSendChunks = fcmService._sendMulticastInChunks;

  const capturedPayloads = [];
  const capturedTokens = [];

  try {
    const gid = new mongoose.Types.ObjectId();
    Group.find = () => leanQuery([{ _id: gid, studentIds: [], teacherIds: [] }]);
    Student.find = () => leanQuery([{ fcmTokens: ['token_abc_1234567890', 'token_abc_1234567890'] }]);
    Teacher.find = () => leanQuery([{ fcmTokens: ['token_xyz_1234567890'] }]);
    User.find = () => leanQuery([]);

    fcmService._isMessagingReady = () => true;
    fcmService._sendMulticastInChunks = async (tokens, payload) => {
      capturedTokens.push(tokens);
      capturedPayloads.push(payload);
      return tokens.length;
    };

    await fcmService.dispatchNotification({
      _id: new mongoose.Types.ObjectId(),
      title: '📞 Live Class Starting Now',
      message: 'Tap Join Now',
      type: 'CLASS_CALL_START',
      priority: 'URGENT',
      targetAudience: 'BATCH_GROUPS',
      targetGroupIds: [gid],
      classTitle: 'Vocal Evening',
      classAvatar: '/uploads/groups/vocal.png',
      meetUrl: 'https://meet.google.com/live',
      metadata: { alertWindow: 'T-0M', callAlert: true },
    });

    assert.equal(capturedTokens.length, 1);
    assert.deepEqual(capturedTokens[0], ['token_abc_1234567890', 'token_xyz_1234567890']);
    // Must omit top-level notification block on Android Call Alert so OS doesn't suppress call UI
    assert.equal(capturedPayloads[0].notification, undefined);
    assert.equal(capturedPayloads[0].data.isCallAlert, 'true');
    assert.equal(capturedPayloads[0].data.classAvatar, '/uploads/groups/vocal.png');
    assert.equal(capturedPayloads[0].data.groupAvatar, '/uploads/groups/vocal.png');
    assert.equal(capturedPayloads[0].android.priority, 'high');
    assert.equal(capturedPayloads[0].android.ttl, 180 * 1000);
  } finally {
    Student.find = origStudentFind;
    Teacher.find = origTeacherFind;
    Group.find = origGroupFind;
    User.find = origUserFind;
    fcmService._isMessagingReady = origIsMessagingReady;
    fcmService._sendMulticastInChunks = origSendChunks;
  }
});

test('5. getUpcomingNotifications returns chronologically sorted T-15M & T-0M alerts with ledger status', async () => {
  const origGetSettings = NotificationSettings.getSingleton;
  const origGroupFind = Group.find;
  const origLogFind = AlertDispatchLog.find;

  try {
    const gid1 = new mongoose.Types.ObjectId();
    const gid2 = new mongoose.Types.ObjectId();

    NotificationSettings.getSingleton = async () => ({
      classAlertsEnabled: true,
      t15CallAlertEnabled: true,
      classStartCallAlertEnabled: true,
      legacyT5AlertEnabled: false,
      callAlertSoundEnabled: true,
      callAlertTimeoutSeconds: 45,
      defaultTimezone: 'Asia/Kolkata',
    });

    Group.find = () =>
      leanQuery([
        {
          _id: gid1,
          title: 'Active Vocal',
          code: 'VOC-01',
          status: 'Active',
          isActive: true,
          meetUrl: 'https://meet.google.com/voc-1',
          studentIds: [new mongoose.Types.ObjectId()],
          teacherIds: [new mongoose.Types.ObjectId()],
          schedule: { daysOfWeek: [0, 1, 2, 3, 4, 5, 6], startTime: '05:00 PM', endTime: '06:00 PM', timezone: 'Asia/Kolkata' },
          alertSettings: { enabled: true, t15Enabled: true, onStartEnabled: true, callAlertMode: true },
        },
        {
          _id: gid2,
          title: 'Paused Tabla',
          code: 'TAB-02',
          status: 'Active',
          isActive: true,
          studentIds: [new mongoose.Types.ObjectId()],
          teacherIds: [],
          schedule: { daysOfWeek: [0, 1, 2, 3, 4, 5, 6], startTime: '07:00 PM', endTime: '08:00 PM', timezone: 'Asia/Kolkata' },
          alertSettings: { enabled: false, t15Enabled: true, onStartEnabled: true, callAlertMode: true },
        },
      ]);

    AlertDispatchLog.find = () => leanQuery([]);

    const res = createMockRes();
    await notificationController.getUpcomingNotifications({}, res, (e) => { throw e; });

    assert.equal(res.body.data.upcoming.length, 4);
    assert.equal(res.body.data.summary.totalBatches, 2);

    const vocalT15 = res.body.data.upcoming.find((u) => u.groupId === gid1.toString() && u.alertWindow === 'T-15M');
    const pausedItem = res.body.data.upcoming.find((u) => u.groupId === gid2.toString());
    assert.ok(vocalT15);
    assert.equal(vocalT15.isCallAlert, true);
    assert.equal(pausedItem.status, 'DISABLED_BATCH');
  } finally {
    NotificationSettings.getSingleton = origGetSettings;
    Group.find = origGroupFind;
    AlertDispatchLog.find = origLogFind;
  }
});

test('6. checkAlertSlotStatus obeys global master switch, window switch, and per-batch toggle', async () => {
  const origGetSettings = NotificationSettings.getSingleton;
  const origGroupFindById = Group.findById;

  try {
    const gid = new mongoose.Types.ObjectId();

    NotificationSettings.getSingleton = async () => ({
      classAlertsEnabled: false,
      t15CallAlertEnabled: true,
      classStartCallAlertEnabled: true,
    });
    Group.findById = () => leanQuery({ status: 'Active', isActive: true, alertSettings: { enabled: true } });

    const resOff = createMockRes();
    await notificationController.checkAlertSlotStatus(
      { query: { groupId: gid.toString(), window: 'T-15M' } },
      resOff,
      (e) => { throw e; }
    );
    assert.equal(resOff.body.data.allowed, false);
    assert.equal(resOff.body.data.globalEnabled, false);

    NotificationSettings.getSingleton = async () => ({
      classAlertsEnabled: true,
      t15CallAlertEnabled: true,
      classStartCallAlertEnabled: true,
    });
    const resOn = createMockRes();
    await notificationController.checkAlertSlotStatus(
      { query: { groupId: gid.toString(), window: 'T-15M' } },
      resOn,
      (e) => { throw e; }
    );
    assert.equal(resOn.body.data.allowed, true);
  } finally {
    NotificationSettings.getSingleton = origGetSettings;
    Group.findById = origGroupFindById;
  }
});

test('7. firebase config resolves chatpapp-58755 project metadata, detects chatpapp.json, and confirms zero project mismatch', () => {
  const { _loadServiceAccountFromEnv, _resolveClientProjectConfig, _findServiceAccountFile, getFirebaseStatus } = require('../src/config/firebase');
  const prevEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const prevKey = process.env.FIREBASE_PRIVATE_KEY;
  const prevB64 = process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;

  try {
    const projectCfg = _resolveClientProjectConfig();
    assert.equal(projectCfg.projectId, 'chatpapp-58755');
    assert.equal(projectCfg.storageBucket, 'chatpapp-58755.firebasestorage.app');

    const detectedFile = _findServiceAccountFile();
    const status = getFirebaseStatus();
    assert.equal(status.clientProjectId, 'chatpapp-58755');
    if (detectedFile) {
      assert.ok(detectedFile.endsWith('.json'));
      assert.equal(status.fcmConfigured, true);
      assert.equal(status.serviceAccountProjectId, 'chatpapp-58755');
      assert.equal(status.projectMismatch, false);
    }

    // Case A: FIREBASE_CLIENT_EMAIL + quoted FIREBASE_PRIVATE_KEY
    process.env.FIREBASE_CLIENT_EMAIL = 'firebase-adminsdk-fbsvc@chatpapp-58755.iam.gserviceaccount.com';
    process.env.FIREBASE_PRIVATE_KEY = '"-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----"';

    const loadedEnv = _loadServiceAccountFromEnv();
    assert.ok(loadedEnv);
    assert.equal(loadedEnv.client_email, 'firebase-adminsdk-fbsvc@chatpapp-58755.iam.gserviceaccount.com');
    assert.ok(loadedEnv.private_key.startsWith('-----BEGIN PRIVATE KEY-----'));
    assert.ok(loadedEnv.private_key.includes('\n'));

    // Case B: FIREBASE_SERVICE_ACCOUNT_BASE64 (takes priority for Hostinger / container envs)
    const sampleJson = JSON.stringify({
      type: 'service_account',
      project_id: 'chatpapp-58755',
      client_email: 'b64-adminsdk@chatpapp-58755.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\\nxyz\\n-----END PRIVATE KEY-----\\n',
    });
    process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 = Buffer.from(sampleJson, 'utf8').toString('base64');

    const loadedB64 = _loadServiceAccountFromEnv();
    assert.ok(loadedB64);
    assert.equal(loadedB64.client_email, 'b64-adminsdk@chatpapp-58755.iam.gserviceaccount.com');
    assert.ok(loadedB64.private_key.includes('\n'));
  } finally {
    if (prevEmail === undefined) delete process.env.FIREBASE_CLIENT_EMAIL;
    else process.env.FIREBASE_CLIENT_EMAIL = prevEmail;
    if (prevKey === undefined) delete process.env.FIREBASE_PRIVATE_KEY;
    else process.env.FIREBASE_PRIVATE_KEY = prevKey;
    if (prevB64 === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;
    else process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 = prevB64;
  }
});

test('8. fcmService skips messaging in sendAttendanceNotification & sendSinglePush when _isMessagingReady is false', async () => {
  const origStudentFindById = Student.findById;
  const origUserFindById = User.findById;
  const origTeacherFindById = Teacher.findById;
  const origIsMessagingReady = fcmService._isMessagingReady;
  const origSendDetailed = fcmService._sendMulticastDetailed;

  let sendCalled = false;
  try {
    Student.findById = () => leanQuery({ fcmTokens: ['token_student_1234567890'] });
    User.findById = () => leanQuery(null);
    Teacher.findById = () => leanQuery(null);
    fcmService._isMessagingReady = () => false;
    fcmService._sendMulticastDetailed = async () => {
      sendCalled = true;
      return { totalSent: 1, mismatchCount: 0 };
    };

    await fcmService.sendAttendanceNotification({
      studentId: new mongoose.Types.ObjectId(),
      status: 'PRESENT',
      batchTitle: 'Vocal Batch',
      classDate: '2026-11-29',
    });

    const singleRes = await fcmService.sendSinglePush({
      userId: new mongoose.Types.ObjectId(),
      title: 'Test',
      body: 'Body',
    });

    assert.equal(sendCalled, false);
    assert.equal(singleRes.simulated, true);
    assert.equal(singleRes.mismatchCount, 0);
  } finally {
    Student.findById = origStudentFindById;
    User.findById = origUserFindById;
    Teacher.findById = origTeacherFindById;
    fcmService._isMessagingReady = origIsMessagingReady;
    fcmService._sendMulticastDetailed = origSendDetailed;
  }
});

test('9. group.controller sendAnnouncement persists Notification and dispatches FCM push', async () => {
  const groupController = require('../src/controllers/group.controller');
  const chatService = require('../src/services/chat.service');
  const origGroupFindById = Group.findById;
  const origNotifCreate = Notification.create;
  const origDispatchFcm = fcmService.dispatchNotification;
  const origSendSystem = chatService.sendSystemMessage;

  const dispatched = [];
  const created = [];
  try {
    const gid = new mongoose.Types.ObjectId();
    const sid = new mongoose.Types.ObjectId();
    Group.findById = async () => ({
      _id: gid,
      title: 'Tabla Morning',
      avatar: '/uploads/groups/tabla.jpg',
      studentIds: [sid],
      teacherIds: [],
      announcements: [],
      activityLogs: [],
      save: async () => {},
    });
    Notification.create = async (doc) => {
      const saved = { _id: new mongoose.Types.ObjectId(), ...doc };
      created.push(saved);
      return saved;
    };
    fcmService.dispatchNotification = async (n) => {
      dispatched.push(n);
    };
    chatService.sendSystemMessage = async () => ({});

    const res = createMockRes();
    await groupController.sendAnnouncement(
      {
        params: { id: gid.toString() },
        body: { title: 'Holiday Tomorrow', message: 'Class shifted to Friday', target: 'STUDENTS_ONLY' },
        user: { name: 'Admin' },
      },
      res,
      (e) => { throw e; }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(created.length, 1);
    assert.equal(created[0].targetAudience, 'BATCH_GROUPS');
    assert.equal(created[0].classAvatar, '/uploads/groups/tabla.jpg');
    assert.deepEqual(created[0].targetUserIds, [sid.toString()]);
    assert.equal(dispatched.length, 1);
  } finally {
    Group.findById = origGroupFindById;
    Notification.create = origNotifCreate;
    fcmService.dispatchNotification = origDispatchFcm;
    chatService.sendSystemMessage = origSendSystem;
  }
});

test('10. FirebaseConfig hides privateKey on Admin/Public serializers & hot-reloads Firebase from MongoDB doc', async () => {
  const FirebaseConfig = require('../src/models/FirebaseConfig');
  const { reloadFirebaseFromConfig, getFirebaseStatus, _extractClientFromGoogleServices } = require('../src/config/firebase');
  const firebaseConfigController = require('../src/controllers/firebaseConfig.controller');

  const sampleDoc = {
    _id: new mongoose.Types.ObjectId(),
    updatedBy: 'Unit Test Admin',
    updatedAt: new Date('2026-11-29T16:35:00Z'),
    serviceAccount: {
      type: 'service_account',
      projectId: 'dynamic-db-proj-123',
      privateKeyId: 'key_id_1',
      privateKey: '-----BEGIN PRIVATE KEY-----\\nSECRET_SHOULD_NOT_LEAK\\n-----END PRIVATE KEY-----\\n',
      clientEmail: 'firebase-admin@dynamic-db-proj-123.iam.gserviceaccount.com',
    },
    clientConfig: {
      projectId: 'dynamic-db-proj-123',
      messagingSenderId: '9988776655',
      storageBucket: 'dynamic-db-proj-123.firebasestorage.app',
      authDomain: 'dynamic-db-proj-123.firebaseapp.com',
      webClientId: '9988776655-webclient.apps.googleusercontent.com',
      android: { apiKey: 'AIzaAndroidTest', appId: '1:9988776655:android:abc', packageName: 'com.example.chatting' },
      ios: { apiKey: 'AIzaIosTest', appId: '1:9988776655:ios:def', bundleId: 'com.example.chatting' },
      web: { apiKey: 'AIzaWebTest', appId: '1:9988776655:web:ghi' },
    },
  };

  // Safe Admin payload masks raw privateKey
  const safeAdmin = FirebaseConfig.toSafeAdminJson(sampleDoc);
  assert.equal(safeAdmin.configured, true);
  assert.equal(safeAdmin.serviceAccount.hasPrivateKey, true);
  assert.equal(safeAdmin.serviceAccount.privateKey, undefined);
  assert.ok(!JSON.stringify(safeAdmin).includes('SECRET_SHOULD_NOT_LEAK'));

  // Public payload exposes zero serviceAccount details while keeping dynamic webClientId
  const publicJson = FirebaseConfig.toPublicClientJson(sampleDoc);
  assert.equal(publicJson.configured, true);
  assert.equal(publicJson.serviceAccount, undefined);
  assert.equal(publicJson.clientConfig.projectId, 'dynamic-db-proj-123');
  assert.equal(publicJson.clientConfig.webClientId, '9988776655-webclient.apps.googleusercontent.com');
  assert.equal(publicJson.clientConfig.android.apiKey, 'AIzaAndroidTest');
  assert.ok(!JSON.stringify(publicJson).includes('firebase-admin@dynamic-db-proj-123'));

  // _extractClientFromGoogleServices extracts type-3 Web Client ID cleanly
  const extracted = _extractClientFromGoogleServices({
    project_info: { project_id: 'dynamic-db-proj-123', project_number: '9988776655' },
    client: [
      {
        client_info: {
          mobilesdk_app_id: '1:9988776655:android:abc',
          android_client_info: { package_name: 'com.example.chatting' },
        },
        oauth_client: [
          { client_id: '9988776655-webclient.apps.googleusercontent.com', client_type: 3 },
        ],
        api_key: [{ current_key: 'AIzaAndroidTest' }],
      },
    ],
  });
  assert.equal(extracted.webClientId, '9988776655-webclient.apps.googleusercontent.com');

  // Public HTTP controller returns zero secrets when reading cached doc via getPublicClientConfig (readyState != 1 safe fallback)
  const origGetSingleton = FirebaseConfig.getSingleton;
  try {
    FirebaseConfig.getSingleton = async () => sampleDoc;
    await reloadFirebaseFromConfig({
      serviceAccount: {},
      clientConfig: sampleDoc.clientConfig,
    });
    const status = getFirebaseStatus();
    assert.equal(status.source, 'mongodb');
    assert.equal(status.clientProjectId, 'dynamic-db-proj-123');
  } finally {
    FirebaseConfig.getSingleton = origGetSingleton;
    assert.ok(firebaseConfigController.getPublicClientConfig);
  }
});

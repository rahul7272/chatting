const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

test('createGroup stores createdBy from authenticated user and records creation details', async () => {
  const controllerPath = require.resolve('../src/controllers/group.controller');
  const originalLoad = Module._load;
  delete require.cache[controllerPath];

  let capturedDoc = null;

  const makeChain = (data) => {
    const chain = {
      populate() {
        return chain;
      },
      lean() {
        return Promise.resolve(data);
      },
      then(resolve, reject) {
        return Promise.resolve(data).then(resolve, reject);
      },
    };
    return chain;
  };

  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === controllerPath) {
      if (request === '../models/Group') {
        return {
          findOne: () => null,
          create: async (doc) => {
            capturedDoc = {
              _id: '660000000000000000000901',
              createdAt: new Date('2026-12-22T07:00:00.000Z'),
              updatedAt: new Date('2026-12-22T07:00:00.000Z'),
              ...doc,
            };
            return capturedDoc;
          },
          findById: () => makeChain(capturedDoc),
        };
      }
      if (request === '../models/Teacher') {
        return { findById: async () => null };
      }
      if (request === '../models/User') {
        return { findById: async () => null };
      }
      if (request === '../config/socket') {
        return { broadcast: () => {} };
      }
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const groupController = require('../src/controllers/group.controller');
    const res = {
      statusCode: 200,
      payload: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(data) {
        this.payload = data;
        return this;
      },
    };

    await groupController.createGroup(
      {
        user: { userId: '670000000000000000000001', role: 'ADMIN', name: 'Rahul Admin' },
        body: {
          title: 'Evening Classical Batch',
          code: 'EVE-CLS-1',
          subject: 'Classical Vocal',
          level: 'Intermediate',
          meetUrl: 'https://meet.google.com/abc-defg-hij',
        },
      },
      res,
      (err) => {
        throw err;
      }
    );

    assert.equal(res.statusCode, 201);
    assert.equal(capturedDoc.createdBy, 'Rahul Admin');
    assert.equal(capturedDoc.activityLogs[0].action, 'Group Created');
    assert.equal(capturedDoc.activityLogs[0].actorName, 'Rahul Admin');
    assert.equal(res.payload.data.group.title, 'Evening Classical Batch');
  } finally {
    Module._load = originalLoad;
    delete require.cache[controllerPath];
  }
});

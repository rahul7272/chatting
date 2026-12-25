const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

function runUpdateProfileWithMockAccount({ role = 'TEACHER', initialAccount, body }) {
  return new Promise((resolve, reject) => {
    const account = {
      ...initialAccount,
      saveCalled: false,
      async save() {
        this.saveCalled = true;
        return this;
      },
    };

    const userLocatorPath = require.resolve('../src/utils/userLocator');
    const originalLoad = Module._load;
    delete require.cache[require.resolve('../src/controllers/user.controller')];

    Module._load = function (request, parent, isMain) {
      if (parent && parent.filename === require.resolve('../src/controllers/user.controller') && request === '../utils/userLocator') {
        const realLocator = originalLoad.call(this, request, parent, isMain);
        return {
          ...realLocator,
          findAccountById: async () => ({ type: role, account }),
          isAccountActive: () => ({ active: true }),
        };
      }
      return originalLoad.call(this, request, parent, isMain);
    };

    try {
      const userController = require('../src/controllers/user.controller');
      const req = {
        user: { userId: 'tch_test_1', role },
        body,
      };
      const res = {
        statusCode: 200,
        payload: null,
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(data) {
          this.payload = data;
          resolve({ statusCode: this.statusCode, payload: data, account });
          return this;
        },
      };
      userController.updateProfile(req, res, reject);
    } finally {
      Module._load = originalLoad;
      delete require.cache[require.resolve('../src/controllers/user.controller')];
    }
  });
}

test('Teacher updateProfile allows editing name, alternativePhoneNumber, city & state only', async () => {
  const { statusCode, payload, account } = await runUpdateProfileWithMockAccount({
    role: 'TEACHER',
    initialAccount: {
      _id: 'tch_test_1',
      name: 'Dr. Sunita Rao',
      phoneNumber: '+919740098765',
      normalizedPhone: '9740098765',
      email: 'sunita@academy.com',
      alternativeEmail: 'alt@academy.com',
      alternativePhoneNumber: '+919123456780',
      qualification: 'Trinity Grade 8',
      experienceYears: 9,
      city: 'Bengaluru',
      state: 'Karnataka',
      bio: 'Handles weekend batches.',
      notes: 'Handles weekend batches.',
    },
    body: {
      name: 'Dr. Sunita Rao Updated',
      alternativePhoneNumber: '+919988776655',
      city: 'Mysuru',
      state: 'Karnataka',
    },
  });

  assert.equal(statusCode, 200);
  assert.equal(payload.success, true);
  assert.equal(account.saveCalled, true);
  assert.equal(account.name, 'Dr. Sunita Rao Updated');
  assert.equal(account.alternativePhoneNumber, '+919988776655');
  assert.equal(account.city, 'Mysuru');
  assert.equal(account.state, 'Karnataka');
});

test('Teacher updateProfile rejects changes to primary phone, emails, qualification, experience, or bio', async () => {
  const restrictedCases = [
    { phoneNumber: '+918888888888' },
    { email: 'new.email@academy.com' },
    { alternativeEmail: 'new.alt@academy.com' },
    { qualification: 'PhD Music' },
    { experienceYears: 20 },
    { bio: 'Modified bio' },
    { notes: 'Modified notes' },
  ];

  for (const body of restrictedCases) {
    const { statusCode, payload, account } = await runUpdateProfileWithMockAccount({
      role: 'TEACHER',
      initialAccount: {
        _id: 'tch_test_1',
        name: 'Dr. Sunita Rao',
        phoneNumber: '+919740098765',
        normalizedPhone: '9740098765',
        email: 'sunita@academy.com',
        alternativeEmail: 'alt@academy.com',
        qualification: 'Trinity Grade 8',
        experienceYears: 9,
        bio: 'Handles weekend batches.',
        notes: 'Handles weekend batches.',
      },
      body,
    });

    assert.equal(statusCode, 403, `Expected 403 for ${JSON.stringify(body)}`);
    assert.equal(payload.success, false);
    assert.equal(account.saveCalled, false);
  }
});

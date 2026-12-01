const { test } = require('node:test');
const assert = require('node:assert/strict');
const storage = require('../storage/blobs');

// Shared fake backing store with independent service instances, as on Netlify.
const stores = new Map();
let failing = false;
storage.skipFsWrites = () => true;
storage.getBlobStore = async (name, options) => {
  assert.equal(options.consistency, 'strong');
  if (!stores.has(name)) stores.set(name, new Map());
  const values = stores.get(name);
  return {
    async get(key, opts) {
      if (failing) throw new Error('storage outage');
      assert.equal(opts.consistency, 'strong');
      const value = values.get(key);
      return value && opts.type === 'json' ? JSON.parse(value) : value || null;
    },
    async set(key, value) {
      if (failing) throw new Error('storage outage');
      values.set(key, value);
    },
    async list({ prefix }) {
      if (failing) throw new Error('storage outage');
      return { blobs: [...values.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })) };
    },
  };
};
function instance() {
  delete require.cache[require.resolve('../services/settingsService')];
  return require('../services/settingsService');
}
const request = (ip) => ({ headers: { 'x-nf-client-connection-ip': ip } });

test('saved IP is immediately accepted by another function instance', async () => {
  const writer = instance();
  const reader = instance();
  const req = request('198.51.100.71');
  assert.equal(await reader.isRequestIpAllowed(req), false);
  assert.equal((await writer.allowCurrentIp(req)).ipAllowed, true);
  assert.equal(await reader.isRequestIpAllowed(req), true);
  await writer.setAllowedIps([], req);
  assert.equal(await reader.isRequestIpAllowed(req), false);
});

test('IP normalization handles mapped IPv4, equivalent IPv6 and proxy chains', () => {
  const service = instance();
  assert.equal(service.getClientIp(request('::ffff:203.0.113.7')), '203.0.113.7');
  assert.equal(service.getClientIp(request('2001:0db8:0000:0000:0000:0000:0000:0001')), '2001:db8::1');
  assert.equal(service.getClientIp({ headers: {
    'x-nf-client-connection-ip': '203.0.113.8',
    'x-forwarded-for': '198.51.100.2, 10.0.0.1',
  } }), '203.0.113.8');
  assert.equal(service.getClientIp({ headers: {
    'client-ip': 'invalid', 'x-forwarded-for': 'bad, 203.0.113.9, 10.0.0.1',
  } }), '203.0.113.9');
});

test('concurrent logins persist across cold starts and retain earlier successes', async () => {
  const first = instance();
  const second = instance();
  await Promise.all([
    first.recordLoginAttempt(request('203.0.113.11'), { email: 'one@example.com', result: 'signed-in' }),
    second.recordLoginAttempt(request('203.0.113.12'), { email: 'two@example.com', result: 'signed-in' }),
  ]);
  await first.recordLoginAttempt(request('203.0.113.11'), { email: 'one@example.com', result: 'rejected' });
  const out = await instance().getSettings(request('203.0.113.11'));
  assert.equal(out.loginAttempts.length, 2);
  assert.equal(out.recentLogins.length, 2);
  assert.deepEqual(new Set(out.recentLogins.map((row) => row.email)), new Set(['one@example.com', 'two@example.com']));
  assert.equal(out.recentLogins.find((row) => row.ip === '203.0.113.11').result, 'signed-in');
});

test('settings read errors never authorize from a stale in-memory allowlist', async () => {
  const service = instance();
  const req = request('198.51.100.72');
  await service.allowCurrentIp(req);
  failing = true;
  try {
    await assert.rejects(service.isRequestIpAllowed(req), { status: 503 });
  } finally {
    failing = false;
  }
});

test('missing blob credentials never fall back to local files on Netlify', async () => {
  const original = storage.getBlobStore;
  // A newly loaded instance captures the unavailable store provider.
  storage.getBlobStore = async () => null;
  try {
    await assert.rejects(instance().allowCurrentIp(request('203.0.113.80')), { status: 503 });
  } finally {
    storage.getBlobStore = original;
  }
});


test('a failed settings write is not acknowledged or cached', async () => {
  const original = storage.getBlobStore;
  storage.getBlobStore = async (name, options) => {
    const store = await original(name, options);
    if (name === 'server-settings') store.set = async () => { throw new Error('write failed'); };
    return store;
  };
  try {
    const service = instance();
    await assert.rejects(service.allowCurrentIp(request('203.0.113.81')), /write failed/);
  } finally {
    storage.getBlobStore = original;
  }
  assert.equal(await instance().isRequestIpAllowed(request('203.0.113.81')), false);
});

test('ending IP sessions revokes existing tokens across instances but allows fresh sign-ins', async () => {
  const service = instance();
  const req = request('203.0.113.90');
  const other = request('203.0.113.91');
  const session = await service.createSessionClaims(req);
  const secondSession = await service.createSessionClaims(req);
  const otherSession = await service.createSessionClaims(other);
  await service.allowCurrentIp(req);
  assert.equal(await service.isSessionRevoked(session, req), false);
  await service.endIpSession('::ffff:203.0.113.90');
  const reader = instance();
  assert.equal(await reader.isSessionRevoked(session, req), true);
  assert.equal(await reader.isSessionRevoked(secondSession, req), true);
  assert.equal(await reader.isSessionRevoked(session, other), true);
  assert.equal(await reader.isSessionRevoked({}, req), true);
  assert.equal(await reader.isSessionRevoked(otherSession, other), false);
  assert.equal(await reader.isRequestIpAllowed(req), true);
  const fresh = await reader.createSessionClaims(req);
  assert.equal(await reader.isSessionRevoked(fresh, req), false);
  await reader.endIpSession(req.headers['x-nf-client-connection-ip']);
  assert.equal(await service.isSessionRevoked(fresh, req), true);
  await assert.rejects(service.endIpSession('invalid'), { status: 400 });
});

test('authenticated requests reject terminated sessions and fail closed during storage outages', async () => {
  const service = instance();
  const { requireAuth } = require('../middleware/auth');
  const jwt = require('jsonwebtoken');
  const req = request('203.0.113.92');
  const claims = await service.createSessionClaims(req);
  req.headers.authorization = `Bearer ${jwt.sign({ sub: '1', ...claims }, process.env.JWT_SECRET || 'jwt_secret')}`;
  let status;
  let body;
  let passed;
  const res = { status(value) { status = value; return this; }, json(value) { body = value; return this; } };
  await requireAuth(req, res, () => { passed = true; });
  assert.equal(passed, true);
  passed = false;
  await service.endIpSession('203.0.113.92');
  await requireAuth(req, res, () => { passed = true; });
  assert.equal(passed, false);
  assert.equal(status, 401);
  assert.match(body.error, /Unauthorized/);
  failing = true;
  try {
    await requireAuth(req, res, () => { passed = true; });
    assert.equal(status, 503);
    assert.equal(passed, false);
  } finally { failing = false; }
});

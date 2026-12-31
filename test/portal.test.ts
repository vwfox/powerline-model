import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assess } from '../src/runtime/assess.ts';
import { DdsrRegistration } from '../src/runtime/ddsr.ts';
import { loadModels, PowerlineDevices } from '../src/runtime/model.ts';
import { parseStatus } from '../src/runtime/plctool.ts';
import { Bearer, portalFromEnv } from '../src/runtime/portal.ts';

const dir = import.meta.dirname;
const modelDir = join(dir, '../model');
const models = loadModels(modelDir);
const config = JSON.parse(readFileSync(join(dir, '../config/adapters.json'), 'utf8')).adapters;
const fixture = readFileSync(join(dir, 'fixtures/status-2026-11-10.txt'), 'utf8');

test('without DDSR_TOKEN_URI there is no portal access', () => {
  assert.equal(portalFromEnv({}), undefined);
  assert.equal(portalFromEnv({ DDSR_TOKEN_URI: '' }), undefined);
});

test('the portal access reads its secret from the file', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'portal-'));
  writeFileSync(join(tmp, 'secret'), 'geheim\n');
  const access = portalFromEnv({
    DDSR_TOKEN_URI: 'http://portal/token', DDSR_CLIENT_ID: 'app-powerline', DDSR_SECRET_FILE: join(tmp, 'secret'),
    DDSR_ISSUER: 'http://portal/realm', DDSR_AUDIENCE: 'powerline',
  });
  assert.deepEqual(access, {
    tokenUri: 'http://portal/token', clientId: 'app-powerline', secret: 'geheim', issuer: 'http://portal/realm', audience: 'powerline',
  });
  assert.throws(() => portalFromEnv({ DDSR_TOKEN_URI: 'http://portal/token', DDSR_CLIENT_ID: 'x', DDSR_SECRET_FILE: join(tmp, 'none') }), /no secret/);
});

test('in the portal: a token for the broker, a new one after 401, and the scheme in the implementation', async () => {
  const calls: { url: string; auth?: string; body?: string }[] = [];
  let tokens = 0;
  let refuseOnce = true;
  const fake = (async (url: string, init: any = {}) => {
    const auth = init.headers?.authorization;
    calls.push({ url, auth, body: init.body });
    if (url === 'http://portal/token') {
      assert.equal(auth, `Basic ${Buffer.from('app-powerline:geheim').toString('base64')}`);
      assert.equal(init.body, 'grant_type=client_credentials&scope=ddsr-broker');
      tokens++;
      return Response.json({ access_token: `t${tokens}`, expires_in: 300 });
    }
    if (url === 'http://broker/implementations' && refuseOnce) {
      refuseOnce = false;
      return new Response('expired', { status: 401 });
    }
    return new Response('ok');
  }) as any;
  const original = globalThis.fetch;
  globalThis.fetch = fake;
  try {
    const devices = new PowerlineDevices(models);
    devices.update(assess(parseStatus(fixture), config, models.rules), '2026-11-10T00:00:00Z');
    const device = devices.find('COVR .4')!;
    const access = { tokenUri: 'http://portal/token', clientId: 'app-powerline', secret: 'geheim', issuer: 'http://portal/realm', audience: 'powerline' };
    const registration = new DdsrRegistration(modelDir, models.powerline, {
      broker: 'http://broker', advertisedHost: 'http://portal/api/powerline/api', provider: 'app-powerline', requestor: 'app-powerline',
      bearer: new Bearer(access, fake), issuer: access.issuer, audience: access.audience,
    });
    await registration.register(device);
    const broker = calls.filter((c) => c.url.startsWith('http://broker/'));
    assert.ok(broker.length > 0 && broker.every((c) => c.auth?.startsWith('Bearer t')), 'every call to the broker carries a token');
    assert.equal(tokens, 2, 'the 401 fetched a second token');
    const implementation = calls.filter((c) => c.url === 'http://broker/implementations').at(-1)!;
    assert.equal(implementation.auth, 'Bearer t2');
    assert.match(implementation.body!, /BearerTokenScheme/);
    assert.match(implementation.body!, /issuer="http:\/\/portal\/realm"/);
    assert.match(implementation.body!, /audiences="powerline"/);
    assert.match(implementation.body!, /host="http:\/\/portal\/api\/powerline\/api"/);
    assert.match(implementation.body!, new RegExp(`name="app-powerline:${device.id}"`));
  } finally {
    globalThis.fetch = original;
  }
});

test('the key from a secret becomes a private file with its line breaks', async () => {
  const { keyText, usableKey } = await import('../src/runtime/key.ts');
  const multi = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\nBBBB\n-----END OPENSSH PRIVATE KEY-----\n';
  assert.equal(keyText(multi), multi);
  assert.equal(keyText(multi.trim()), multi);
  assert.equal(keyText('-----BEGIN OPENSSH PRIVATE KEY----- AAAA BBBB -----END OPENSSH PRIVATE KEY-----'), multi);
  assert.equal(keyText(multi.replaceAll('\n', '\\n')), multi);
  const tmp = mkdtempSync(join(tmpdir(), 'key-'));
  writeFileSync(join(tmp, 'k'), multi.trim(), { mode: 0o644 });
  const copy = usableKey(join(tmp, 'k'));
  assert.notEqual(copy, join(tmp, 'k'));
  assert.equal(readFileSync(copy, 'utf8'), multi);
  const { statSync } = await import('node:fs');
  assert.equal(statSync(copy).mode & 0o777, 0o600);
  assert.equal(usableKey(join(tmp, 'none')), join(tmp, 'none'));
});

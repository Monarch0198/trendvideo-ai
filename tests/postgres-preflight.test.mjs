import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, connect } from 'node:net';
import { createSecureContext, TLSSocket } from 'node:tls';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { probeTLS } from '../postgres/preflight.mjs';

const env = { TV_PG_HOST: 'db.internal', TV_PG_CA: '-----BEGIN CERTIFICATE-----' };
const resolve = async () => [{ address: '10.0.0.2' }];
const forbidden = () => { assert.fail('Unexpected TCP connection'); };

test('missing CA, public or mixed DNS, and DNS failure fail closed', async () => {
  assert.equal((await probeTLS({ ...env, TV_PG_CA: '' }, { resolve, dial: forbidden })).code, 'CONFIG_REQUIRED');
  for (const address of ['127.0.0.1', '8.8.8.8', '169.254.169.254']) {
    assert.equal((await probeTLS(env, { resolve: async () => [...await resolve(), { address }], dial: forbidden })).code, 'PRIVATE_DNS_REQUIRED');
  }
  assert.equal((await probeTLS(env, { resolve: async () => { throw Error('DNS'); }, dial: forbidden })).code, 'DNS_FAILED');
  assert.equal((await probeTLS(env, { resolve: () => new Promise(() => {}), dial: forbidden, timeout: 20 })).code, 'DNS_FAILED');
});

async function withServer(handler, work) {
  const server = createServer(handler);
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    return await work(options => {
      assert.deepEqual(options, { host: '10.0.0.2', port: 5432 });
      return connect({ host: '127.0.0.1', port: server.address().port });
    });
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
}

function checkRequest(data) {
  assert.equal(data.toString('hex'), '0000000804d2162f');
}

for (const [reply, expected] of [['N', 'TLS_NOT_OFFERED'], ['X', 'INVALID_SSL_REPLY'], ['NN', 'INVALID_SSL_REPLY']]) {
  test(`server reply ${reply} never causes a plaintext login`, async () => {
    await withServer(socket => {
      socket.once('data', data => { checkRequest(data); socket.write(reply); });
      let received = 0;
      socket.on('data', data => { received += data.length; assert.equal(received, 8); });
    }, async dial => assert.equal((await probeTLS(env, { resolve, dial })).code, expected));
  });
}

test('silent endpoint times out', async () => {
  await withServer(socket => socket.once('data', checkRequest), async dial => {
    assert.equal((await probeTLS(env, { resolve, dial, timeout: 100 })).code, 'TIMEOUT');
  });
});

test('TLS verifies the trusted name and rejects a different hostname', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tv-preflight-'));
  try {
    const keyFile = join(dir, 'key.pem'), certFile = join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=db.internal', '-addext', 'subjectAltName=DNS:db.internal', '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' });
    const key = readFileSync(keyFile), cert = readFileSync(certFile);
    const context = createSecureContext({ key, cert });
    await withServer(socket => socket.once('data', data => {
      checkRequest(data);
      socket.write('S');
      const secure = new TLSSocket(socket, { isServer: true, secureContext: context });
      secure.on('error', () => {});
      secure.on('data', () => assert.fail('No PostgreSQL startup or credentials expected'));
    }), async dial => {
      const trusted = { ...env, TV_PG_CA: cert.toString() };
      const good = await probeTLS(trusted, { resolve, dial });
      assert.equal(good.code, 'TLS_VERIFIED');
      assert.match(good.protocol, /^TLSv1\.[23]$/);
      const bad = await probeTLS({ ...trusted, TV_PG_HOST: 'other.internal' }, { resolve, dial });
      assert.equal(bad.code, 'TLS_VERIFICATION_FAILED');
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('the credentialed client and probe share the same DNS checks',async()=>{
  const {managedConfig}=await import('../postgres/database.mjs');
  const valid={...env,TV_PG_USER:'web',TV_PG_DATABASE:'db',TV_PG_PASSWORD:'fake'};
  for(const name of ['db..internal','db.-internal','172.16.0.1','a'.repeat(64),undefined]) {
    const invalid={...valid,TV_PG_HOST:name};
    assert.equal((await probeTLS(invalid,{resolve,dial:forbidden})).code,'CONFIG_REQUIRED');
    await assert.rejects(managedConfig(invalid,resolve));
  }
  for(const key of ['TV_PG_DATABASE','TV_PG_USER'])
    await assert.rejects(managedConfig({...valid,[key]:undefined},resolve));
});

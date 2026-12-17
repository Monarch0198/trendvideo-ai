import {validEndpoint,resolvePrivate} from './endpoint.mjs';
import { lookup } from 'node:dns/promises';
import { connect as tcpConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { pathToFileURL } from 'node:url';

// Probe only the PostgreSQL SSLRequest and TLS handshake. No StartupMessage,
// username, password, SQL, database contents, or fallback to plaintext.
const result = (code, extra = {}) => ({ ok: code === 'TLS_VERIFIED', code, ...extra });

export async function probeTLS(env, { resolve = lookup, dial = tcpConnect, timeout = 10000 } = {}) {
  const name = env.TV_PG_HOST, ca = env.TV_PG_CA;
  if (!validEndpoint(name,ca)) return result('CONFIG_REQUIRED');
  let host;
  try {host=await resolvePrivate(name,resolve,timeout);}
  catch {return result('DNS_FAILED');}
  if (!host) return result('PRIVATE_DNS_REQUIRED');
  // Match managedConfig: connect to the first pinned private address, verify DNS name.
  return new Promise(resolveResult => {
    let raw, secure, phase = 'TCP', done = false;
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      secure?.destroy();
      raw?.destroy();
      resolveResult(value);
    };
    const timer = setTimeout(() => finish(result('TIMEOUT', { phase })), timeout);
    try {
      raw = dial({ host, port: 5432 });
      raw.on('error', () => finish(result('CONNECTION_FAILED', { phase })));
      raw.on('close', () => finish(result('CONNECTION_CLOSED', { phase })));
      raw.once('connect', () => {
        if (done) return;
        phase = 'SSL_REQUEST';
        const request = Buffer.alloc(8);
        request.writeUInt32BE(8, 0);
        request.writeUInt32BE(80877103, 4);
        raw.once('data', data => {
          if (done) return;
          if (data.length !== 1) return finish(result('INVALID_SSL_REPLY'));
          if (data[0] === 78) return finish(result('TLS_NOT_OFFERED'));
          if (data[0] !== 83) return finish(result('INVALID_SSL_REPLY'));
          phase = 'TLS';
          try {
            secure = tlsConnect({ socket: raw, servername: name, ca,
              rejectUnauthorized: true, minVersion: 'TLSv1.2' });
            secure.on('error', () => finish(result('TLS_VERIFICATION_FAILED')));
            secure.on('close', () => finish(result('CONNECTION_CLOSED', { phase })));
            secure.once('secureConnect', () => finish(secure.authorized
              ? result('TLS_VERIFIED', { protocol: secure.getProtocol() })
              : result('TLS_VERIFICATION_FAILED')));
          } catch { finish(result('TLS_VERIFICATION_FAILED')); }
        });
        raw.write(request);
      });
    } catch { finish(result('CONNECTION_FAILED', { phase })); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outcome = await probeTLS(process.env);
  console.log(JSON.stringify(outcome));
  if (!outcome.ok) process.exitCode = 1;
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exercise } from '../server/stage-check.mjs';

test('synthetic stage restores the same order and never submits twice', async t=>{
  const root=mkdtempSync(join(tmpdir(),'tv-check-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const secret=randomBytes(32).toString('hex');
  const origin='https://stage.invalid';
  const original=globalThis.fetch;
  await exercise(root,origin,secret);
  await exercise(root,origin,secret);
  await assert.rejects(exercise(root,origin,randomBytes(32).toString('hex')));
  assert.equal(globalThis.fetch,original);
});

import { createHmac } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { deviceLogin } from '../server/stage-login.mjs';

test('device approval binds origin, time and private cookie, not a public code or forwarded address', async t=>{
  const root=mkdtempSync(join(tmpdir(),'tv-login-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  let time=Date.now();
  const until=time+1200000, origin='https://stage.invalid', key=randomBytes(32).toString('hex');
  const login=deviceLogin({root,origin,key,until,now:()=>time});
  const get=(cookie='',suffix='')=>login.login(new Request(origin+'/stage/login'+suffix,{headers:{cookie}}));
  const first=await get();
  const cookie=first.headers.get('Set-Cookie').split(';')[0];
  const id=(await first.text()).match(/id="device">([a-f0-9]{24})</)[1];
  assert.equal(login.authorized(cookie),false);
  assert.equal((await get(cookie,'?id='+id)).status,403);
  for (const suffix of ['/','?utm_source=chatgpt.com','/?utm_source=shared&utm_medium=link']) {
    const redirect=await get(cookie,suffix);
    assert.equal(redirect.status,303);
    assert.equal(redirect.headers.get('Location'),'/stage/login');
    assert.equal(redirect.headers.get('Set-Cookie'),null);
    assert.equal(login.authorized(cookie),false);
  }
  const approve=host=>writeFileSync(join(root,'stage-approval.txt'),
    createHmac('sha256',key).update(host+'\napprove:'+until+':'+id).digest('hex'));
  approve('https://other.invalid');
  assert.equal((await get(cookie)).status,200);
  approve(origin);
  assert.equal((await get(cookie)).status,303);
  assert.equal(login.authorized(cookie),true);
  assert.equal(login.authorized(cookie+'; '+cookie),false);
  assert.equal(login.authorized('__Host-tv-stage='+id),false);
  assert.equal(login.authorized((await get()).headers.get('Set-Cookie').split(';')[0]),false);
  for(let i=0;i<30;i++) await get();
  assert.equal((await get()).status,429);
  time+=600000;
  assert.equal(login.authorized(cookie),false);
  time=until;
  assert.equal((await get()).status,403);
});

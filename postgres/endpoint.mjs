import { isIPv4 } from 'node:net';

export function privateAddress(ip) {
  return isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
}

// Used both by credential-free preflight and pg. Disallow numeric DNS aliases,
// empty labels, search suffix escapes and mixed public/private answers.
export function validEndpoint(name,ca) {
  return typeof name==='string' && name.length<=253 && /[a-z]/.test(name) &&
    name.split('.').every(label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    typeof ca==='string' && ca.includes('-----BEGIN CERTIFICATE-----');
}

export async function resolvePrivate(name,lookup,timeout=10000) {
  let timer;
  try {
    const records=await Promise.race([lookup(name,{all:true,family:4}),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('DNS timeout')),timeout);})]);
    return records?.length && records.every(r=>privateAddress(r.address)) ? records[0].address : null;
  } finally {clearTimeout(timer);}
}

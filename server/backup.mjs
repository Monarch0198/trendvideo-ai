import { DatabaseSync, backup } from 'node:sqlite';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, writeFile, link, mkdir, mkdtemp, open, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { filename, openStage, stageDirectory, verify } from './storage.mjs';

const magic = Buffer.from('TVSTAGE1');
function keyBytes(key) {
  if (!/^[\da-f]{64}$/i.test(key || '')) throw Error('Backup key required');
  return Buffer.from(key,'hex');
}
async function sync(path) {
  const file = await open(path,'r');
  try { await file.sync(); } finally { await file.close(); }
}
function checkFile(path) {
  const copy = new DatabaseSync(path,{readOnly:true});
  try { verify(copy); } finally { copy.close(); }
}

// Offline only. Never copy a live SQLite file, publish a partial archive or
// overwrite an earlier backup. Keep the temporary snapshot off the data mount.
export async function saveStage(root, archive, secret) {
  const key = keyBytes(secret);
  const db = openStage(root,{snapshot:true});
  try {
    const temp = await mkdtemp(join(tmpdir(),'tv-snapshot-'));
    try {
      const plain = join(temp,filename);
      await backup(db,plain);
      checkFile(plain);
      const dir = await mkdtemp(join(dirname(archive),'.tv-archive-'));
      try {
        const path = join(dir,'encrypted');
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm',key,iv);
        cipher.setAAD(magic);
        await writeFile(path,Buffer.concat([magic,iv]),{flag:'wx',mode:0o600});
        await pipeline(createReadStream(plain),cipher,createWriteStream(path,{flags:'a'}));
        await appendFile(path,cipher.getAuthTag());
        await sync(path);
        await link(path,archive);
        await sync(dirname(archive));
      } finally { await rm(dir,{recursive:true,force:true}); }
    } finally { await rm(temp,{recursive:true,force:true}); }
  } finally { db.close(); }
}

export async function restoreStage(root, archive, secret) {
  const key = keyBytes(secret);
  const dir = stageDirectory(root);
  const temp = await mkdtemp(join(root,'.tv-restore-'));
  try {
    const path = join(temp,filename);
    const file = await open(archive,'r');
    try {
      const {size} = await file.stat();
      const header = Buffer.alloc(magic.length+12), tag = Buffer.alloc(16);
      if (size <= header.length+tag.length ||
          (await file.read(header,0,header.length,0)).bytesRead !== header.length ||
          !header.subarray(0,magic.length).equals(magic) ||
          (await file.read(tag,0,tag.length,size-tag.length)).bytesRead !== tag.length)
        throw Error('Invalid archive');
      const decipher = createDecipheriv('aes-256-gcm',key,header.subarray(magic.length));
      decipher.setAAD(magic);
      decipher.setAuthTag(tag);
      await pipeline(file.createReadStream({start:header.length,end:size-tag.length-1}),
        decipher,createWriteStream(path,{flags:'wx',mode:0o600}));
    } finally { await file.close(); }
    // No SQLite access until the entire stream is authenticated.
    checkFile(path);
    await sync(path);
    await mkdir(dir,{mode:0o700});
    await link(path,join(dir,filename));
    await unlink(path);
    await sync(dir);
    await sync(root);
  } finally { await rm(temp,{recursive:true,force:true}); }
}

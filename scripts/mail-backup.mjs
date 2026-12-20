// Operates only on a completed, consistent Stalwart snapshot archive. Never walk live storage.
import { createReadStream, createWriteStream, openAsBlob } from 'node:fs';
import { link, mkdtemp, open, rm, stat } from 'node:fs/promises';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { dirname, basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const format = Buffer.from('RVBACK01');
const headerSize = format.length + 12;
const tagSize = 16;

async function publish(destination, write) {
  const dir = await mkdtemp(join(dirname(destination), '.revlet-backup-'));
  const tmp = join(dir, 'archive');
  try {
    await write(tmp);
    await link(tmp, destination); // atomic, no overwrite
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function encryptSnapshot(source, destination, key) {
  const info = await stat(source);
  if (!info.isFile() || !info.size || info.size >= 2 ** 36 - 32) throw Error('Invalid snapshot size');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(format);
  await publish(destination, async tmp => {
    async function* encrypt() {
      yield format;
      yield iv;
      for await (const block of createReadStream(source)) yield cipher.update(block);
      yield cipher.final();
      yield cipher.getAuthTag();
    }
    await pipeline(encrypt(), createWriteStream(tmp, { flags: 'wx', mode: 0o600 }));
    if ((await stat(tmp)).size !== info.size + headerSize + tagSize) throw Error('Snapshot changed');
  });
}

export async function restoreSnapshot(source, destination, key) {
  const input = await open(source, 'r');
  try {
    const { size } = await input.stat();
    const header = Buffer.alloc(headerSize), tag = Buffer.alloc(tagSize);
    if (size <= headerSize + tagSize ||
        (await input.read(header, 0, headerSize, 0)).bytesRead !== headerSize ||
        !header.subarray(0, format.length).equals(format) ||
        (await input.read(tag, 0, tagSize, size - tagSize)).bytesRead !== tagSize) throw Error('Invalid archive');
    const cipher = createDecipheriv('aes-256-gcm', key, header.subarray(format.length));
    cipher.setAAD(format);
    cipher.setAuthTag(tag);
    await publish(destination, tmp => pipeline(
      input.createReadStream({ start: headerSize, end: size - tagSize - 1, autoClose: false }),
      cipher, createWriteStream(tmp, { flags: 'wx', mode: 0o600 })));
  } finally {
    await input.close();
  }
}

export async function uploadSnapshot(file, origin, token) {
  const name = basename(file);
  const url = new URL('/backup/upload', origin);
  if (url.protocol !== 'https:' || !token || !/^stalwart-[a-zA-Z0-9._-]{8,150}\.tar\.gz\.enc$/.test(name))
    throw Error('Invalid backup destination');
  url.searchParams.set('name', name);
  const blob = await openAsBlob(file);
  const header = Buffer.from(await blob.slice(0, format.length).arrayBuffer());
  if (!header.equals(format) || blob.size <= headerSize + tagSize) throw Error('Expected encrypted archive');
  const hash = createHash('sha256');
  for await (const block of createReadStream(file)) hash.update(block);
  const sha256 = hash.digest('hex');
  const response = await fetch(url, {
    method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(900000), body: blob,
    headers: { authorization: 'Bearer ' + token, 'X-Revlet-SHA256': sha256 },
  });
  if (response.status !== 201) throw Error('Backup upload failed');
  const receipt = await response.json();
  if (receipt.ok !== true || receipt.sha256 !== sha256 || receipt.sizeBytes !== blob.size ||
      receipt.key !== 'stalwart/' + name) throw Error('Backup receipt mismatch');
  return { name, sizeBytes: blob.size, sha256 };
}

async function main() {
  const [, , command, source, destination] = process.argv;
  if (command === 'upload') {
    console.log(await uploadSnapshot(source, process.env.BACKUP_WORKER_ORIGIN, process.env.BACKUP_UPLOAD_SECRET));
  } else {
    const key = Buffer.from(process.env.BACKUP_ARCHIVE_KEY_BASE64 || '', 'base64');
    if (key.length !== 32 || !source || !destination) throw Error('Expected archive key, source and destination');
    if (command === 'encrypt') await encryptSnapshot(source, destination, key);
    else if (command === 'restore') await restoreSnapshot(source, destination, key);
    else throw Error('Unknown command');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();

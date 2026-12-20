import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { encryptSnapshot, restoreSnapshot, uploadSnapshot } from '../scripts/mail-backup.mjs';

test('archive encryption, verified upload, recovery, no overwrite and tamper rejection', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'revlet-fixture-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const input = join(dir, 'fixture'), name = 'stalwart-fixture1.tar.gz.enc';
  const archive = join(dir, name), output = join(dir, 'restored');
  const fixture = randomBytes(200000), key = randomBytes(32);
  await writeFile(input, fixture);
  await encryptSnapshot(input, archive, key);
  await restoreSnapshot(archive, output, key);
  assert.deepEqual(await readFile(output), fixture);
  await assert.rejects(restoreSnapshot(archive, output, key));
  const bytes = await readFile(archive);
  t.mock.method(globalThis, 'fetch', async (_url: URL, opts: any) => Response.json({
    ok:true, key:'stalwart/'+name, sha256:opts.headers['X-Revlet-SHA256'], sizeBytes:bytes.length,
  }, { status:201 }));
  assert.equal((await uploadSnapshot(archive, 'https://fixture.test', 'test')).sizeBytes, bytes.length);
  bytes[42] ^= 1;
  await writeFile(archive, bytes);
  await assert.rejects(restoreSnapshot(archive, output+'2', key));
  await assert.rejects(readFile(output+'2'), { code:'ENOENT' });
});

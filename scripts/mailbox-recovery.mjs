// Operator CLI. Use a mailbox-scoped JMAP credential and a separate archive key.
import { createHash } from 'node:crypto';
import { mkdtemp, open, rm, chmod } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { encryptSnapshot, restoreSnapshot } from './mail-backup.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const segment = value => {
  if (!value || typeof value !== 'string' || /^\.{1,2}$/.test(value)) throw Error('Missing resource identifier');
  return encodeURIComponent(value);
};

export async function connect(origin, address, password, send = fetch) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.username || url.password || !password ||
      !/^[^:@\s]+@[^:@\s]+$/.test(address)) throw Error('Invalid mailbox configuration');
  async function request(path, body, type = 'application/json') {
    const response = await send(url.origin + path, {
      headers: { Authorization: 'Basic ' + Buffer.from(address + ':' + password).toString('base64'), 'Content-Type': type },
      method: body ? 'POST' : 'GET', body, signal: AbortSignal.timeout(120000), redirect: 'error',
    });
    if (!response.ok) throw Error('Mailbox request failed (' + response.status + ')');
    return response;
  }
  const session = await (await request('/.well-known/jmap')).json();
  const accountId = session.primaryAccounts?.['urn:ietf:params:jmap:mail'];
  if (!session.accounts?.[accountId]?.isPersonal || session.username?.toLowerCase() !== address.toLowerCase())
    throw Error('Expected the personal mailbox of the signed-in user');
  const account = segment(accountId);
  return {
    accountId, address, origin: url.origin,
    async call(method, args = {}) {
      const res = await request('/jmap/', JSON.stringify({
        using: ['urn:ietf:params:jmap:core','urn:ietf:params:jmap:mail'],
        methodCalls: [[method, { ...args, accountId }, 'op']],
      }));
      const [name, result, id] = (await res.json()).methodResponses?.[0] || [];
      if (name !== method || id !== 'op' || result.accountId !== accountId) throw Error('Unconfirmed ' + method);
      return result;
    },
    async download(blob) {
      const res = await request('/jmap/download/' + account + '/' + segment(blob) + '/message.eml');
      if (res.status !== 200) throw Error('Incomplete MIME');
      return Buffer.from(await res.arrayBuffer());
    },
    async upload(bytes) {
      const res = await (await request('/jmap/upload/' + account + '/', bytes, 'message/rfc822')).json();
      if (!res.blobId || res.accountId !== accountId || res.size !== bytes.length) throw Error('Upload mismatch');
      return res.blobId;
    },
  };
}

async function temporary(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'revlet-recovery-'));
  try {
    await chmod(dir, 0o700);
    return await fn(join(dir, 'snapshot'));
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function* messages(api) {
  let position = 0, state, queryState, total;
  const seen = new Set();
  do {
    const q = await api.call('Email/query', { position, limit: 50, calculateTotal: true });
    total ??= q.total;
    queryState ??= q.queryState;
    if (!Number.isSafeInteger(total) || total !== q.total || !queryState || queryState !== q.queryState ||
        q.position !== position || !Array.isArray(q.ids) || (!q.ids.length && position < total)) throw Error('Mailbox changed during query');
    const page = await api.call('Email/get', { ids: q.ids, properties: ['id','blobId','mailboxIds','keywords','receivedAt','size'] });
    state ??= page.state;
    if (!state || page.state !== state || page.list.length !== q.ids.length) throw Error('Incomplete snapshot');
    for (const item of page.list) {
      if (seen.has(item.id) || !q.ids.includes(item.id)) throw Error('Duplicate or missing message');
      seen.add(item.id);
      const bytes = await api.download(item.blobId);
      if (!bytes.length || bytes.length !== item.size) throw Error('Incomplete message');
      yield { item, bytes, hash: digest(bytes) };
    }
    position += q.ids.length;
  } while (position < total);
  if (position !== total || (await api.call('Email/get', { ids: [] })).state !== state) throw Error('Mailbox changed during export');
}

export async function snapshot(api, path, key) {
  return temporary(async tmp => {
    const folders = await api.call('Mailbox/get');
    const at = new Date().toISOString();
    const file = await open(tmp, 'wx', 0o600);
    let count = 0, size = 0;
    try {
      const write = row => file.writeFile(JSON.stringify(row) + '\n');
      await write({ version: 1, at, address: api.address, origin: api.origin, accountId: api.accountId,
        folders: folders.list.map(({id,name,parentId,role}) => ({id,name,parentId,role})) });
      for await (const {item,bytes,hash} of messages(api)) {
        if (!Object.keys(item.mailboxIds).length || Object.keys(item.mailboxIds).some(id => !folders.list.some(f => f.id === id)))
          throw Error('Unresolved folder');
        await write({ item, hash, mime: bytes.toString('base64') });
        size += bytes.length;
        count++;
      }
      if (!folders.state || (await api.call('Mailbox/get')).state !== folders.state) throw Error('Folders changed during export');
      await write({ count, size });
      await file.sync();
    } finally { await file.close(); }
    await encryptSnapshot(tmp, path, key);
    return { at, count, size };
  });
}

async function* lines(path) {
  const input = createReadStream(path);
  try { for await (const line of createInterface({ input, crlfDelay: Infinity })) yield JSON.parse(line); }
  finally { input.destroy(); }
}

export async function recover(path, key, api, messageId) {
  return temporary(async tmp => {
    await restoreSnapshot(path, tmp, key);
    let header, count = 0, size = 0, final = false, selected = 0;
    const ids = new Set();
    for await (const row of lines(tmp)) {
      if (!header) {
        if (row.version !== 1 || !Array.isArray(row.folders)) throw Error('Unsupported archive');
        header = row;
      } else if (final) throw Error('Unexpected archive record');
      else if (row.item) {
        const bytes = Buffer.from(row.mime, 'base64');
        if (ids.has(row.item.id) || digest(bytes) !== row.hash || bytes.length !== row.item.size) throw Error('Invalid message');
        ids.add(row.item.id);
        if (!messageId || messageId === row.item.id) selected++;
        size += bytes.length;
        count++;
      } else {
        if (count !== row.count || size !== row.size) throw Error('Manifest mismatch');
        final = true;
      }
    }
    if (!final || (messageId && !selected)) throw Error('Incomplete snapshot or missing message');
    const report = { at: header.at, count, size, selected, imported: 0, skipped: 0 };
    if (!api) return report;
    if (api.address !== header.address || api.accountId !== header.accountId || api.origin !== header.origin)
      throw Error('Destination mailbox mismatch');
    const folders = (await api.call('Mailbox/get')).list;
    const existing = new Map();
    for await (const {hash,item} of messages(api)) {
      if (!existing.has(hash)) existing.set(hash, []);
      existing.get(hash).push(item);
    }
    const mapping = new Map();
    async function folder(id, path = new Set()) {
      if (mapping.has(id)) return mapping.get(id);
      const original = header.folders.find(f => f.id === id);
      if (!original || path.has(id)) throw Error('Invalid folder tree');
      path.add(id);
      const parentId = original.parentId ? await folder(original.parentId, path) : null;
      let found = folders.find(f => original.role ? f.role === original.role :
        f.name === original.name && (f.parentId ?? null) === parentId);
      if (!found) {
        const data = {name:original.name, parentId};
        const res = await api.call('Mailbox/set', { create: { recovered: data } });
        if (!res.created?.recovered?.id) throw Error('Folder creation unconfirmed');
        found = {...data, id:res.created.recovered.id};
        folders.push(found);
      }
      mapping.set(id, found.id);
      return found.id;
    }
    for await (const row of lines(tmp)) {
      if (!row.item || (messageId && row.item.id !== messageId)) continue;
      const mailboxIds = Object.create(null);
      for (const id of Object.keys(row.item.mailboxIds)) mailboxIds[await folder(id)] = true;
      const candidates = existing.get(row.hash) || [];
      const same = candidates.findIndex(item=>Object.keys(mailboxIds).every(k=>item.mailboxIds[k]));
      if (same >= 0) {
        candidates.splice(same,1);
        report.skipped++;
        continue;
      }
      const blobId = await api.upload(Buffer.from(row.mime, 'base64'));
      const result = await api.call('Email/import', {emails:{restored:{ blobId, mailboxIds,
        keywords:row.item.keywords, receivedAt:row.item.receivedAt }}});
      const id = result.created?.restored?.id;
      if (!id) throw Error('Unconfirmed import. Reconcile before retrying.');
      const check = await api.call('Email/get', { ids:[id], properties:['id','blobId','mailboxIds'] });
      const saved = check.list?.[0];
      if (saved?.id !== id || Object.keys(mailboxIds).some(k => !saved.mailboxIds[k]) ||
          digest(await api.download(saved.blobId)) !== row.hash) throw Error('Restored message failed verification');
      report.imported++;
    }
    return report;
  });
}

async function main() {
  const [command,path,id] = process.argv.slice(2);
  const key = Buffer.from(process.env.BACKUP_ARCHIVE_KEY_BASE64 || '', 'base64');
  if (!path || key.length !== 32) throw Error('Archive path and 32-byte key required');
  if (command === 'verify') return recover(path,key);
  if (!['export','restore','scheduled'].includes(command)) throw Error('Unknown command');
  const api = await connect(process.env.STALWART_BASE_URL, process.env.MAILBOX_ADDRESS, process.env.MAILBOX_APP_PASSWORD);
  if (command === 'restore') {
    if (!id) throw Error('Specify a message ID or --all');
    return recover(path,key,api,id === '--all' ? null : id);
  }
  const report = await snapshot(api,path,key);
  if (command === 'scheduled') {
    await recover(path,key);

  }
  return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().then(console.log).catch(() => { console.error('Mailbox operation failed. Reconcile before retrying.'); process.exitCode = 1; });

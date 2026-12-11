// Run from revlet. Inventory first with --project <firebase-project>.
// To execute the reviewed inventory, add --confirm --inventory <digest>.
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import type { CollectionReference } from 'firebase-admin/firestore';

const customerCollections = [
  'organizations', 'users', 'teamMembers', 'mailDomainBindings',
  'mailSnoozes', 'supportTickets', 'system_zone_bindings',
];
const sesConfigurationSet = 'revlet-ses-cfg-default';
const principalKinds = ['Domain', 'Account', 'MailingList'] as const;
type PrincipalKind = typeof principalKinds[number];
type StalwartPrincipal = {
  id: string;
  name: string;
  emailAddress?: string;
  domainId?: string;
  aliases?: Record<string, { domainId?: string } | boolean>;
};

function normalized(value: string) {
  return value.trim().toLowerCase().replace(/\.$/, '');
}

function isRevletDomain(value: string) {
  const domain = normalized(value);
  return domain === 'revlet.me' || domain.endsWith('.revlet.me');
}

function addressDomain(address: string) {
  return address.slice(address.lastIndexOf('@') + 1);
}

async function main() {
  const { values } = parseArgs({ options: {
    project: { type: 'string' },
    'dry-run': { type: 'boolean' },
    confirm: { type: 'boolean' },
    inventory: { type: 'string' },
  } });
  if (!values.project || (values.confirm && (values['dry-run'] || !values.inventory))) {
    console.error('Usage: node --import tsx scripts/clean-slate-reset.ts --project <project> [--dry-run | --confirm --inventory <digest>]');
    process.exitCode = 1;
    return;
  }

  const { loadEnvConfig } = await import('@next/env');
  loadEnvConfig(process.cwd());
  const { adminAuth, adminDb, isFirebaseAdminConfigured } = await import('../src/firebase/admin');
  if (!isFirebaseAdminConfigured || adminAuth.app.options.projectId !== values.project) {
    throw new Error('Firebase project does not match the requested project.');
  }
  const region = (process.env.REVLET_AWS_REGION || process.env.AWS_REGION || '').trim();
  if (!region) throw new Error('Set REVLET_AWS_REGION or AWS_REGION explicitly.');
  const { callAwsSesV2Api } = await import('../src/lib/revlet-alerts');
  const { callStalwartJmap, getStalwartConfig } = await import('../src/lib/mail-internal');
  const stalwart = getStalwartConfig();

  async function listDocuments(collection: CollectionReference): Promise<string[]> {
    const paths: string[] = [];
    for (const ref of await collection.listDocuments()) {
      paths.push(ref.path);
      for (const child of await ref.listCollections()) {
        for (const path of await listDocuments(child)) paths.push(path);
      }
    }
    return paths.sort();
  }

  const users: string[] = [];
  let authPage: string | undefined;
  do {
    const result = await adminAuth.listUsers(1000, authPage);
    users.push(...result.users.map(user => user.uid));
    authPage = result.pageToken;
  } while (authPage);
  users.sort();

  const documents: string[] = [];
  for (const name of customerCollections) {
    for (const path of await listDocuments(adminDb.collection(name))) documents.push(path);
  }

  const identities: string[] = [];
  let sesPage: string | undefined;
  const seenSesPages = new Set<string>();
  do {
    const response = await callAwsSesV2Api('GET', '/v2/email/identities', undefined,
      sesPage ? { NextToken: sesPage } : {});
    if (!response.ok || !Array.isArray(response.data?.EmailIdentities)) {
      throw new Error('Could not inventory SES identities.');
    }
    for (const entry of response.data.EmailIdentities) {
      if (typeof entry.IdentityName !== 'string' || !entry.IdentityName) {
        throw new Error('Unexpected SES identity record.');
      }
      identities.push(entry.IdentityName);
    }
    sesPage = response.data.NextToken;
    if (sesPage) {
      if (seenSesPages.has(sesPage)) throw new Error('SES pagination repeated a page.');
      seenSesPages.add(sesPage);
    }
  } while (sesPage);

  async function listPrincipals(kind: PrincipalKind): Promise<StalwartPrincipal[]> {
    const method = `x:${kind}/query`;
    const getMethod = `x:${kind}/get`;
    const properties = kind === 'Domain' ? ['id', 'name', 'aliases'] : ['id', 'name', 'emailAddress', 'domainId', 'aliases'];
    const items = new Map<string, StalwartPrincipal>();
    let queryState: string | undefined;
    while (true) {
      const response = await callStalwartJmap([[method,
        { accountId: 'b', position: items.size, limit: 100, calculateTotal: true }, 'query']]);
      const page = response.find(item => item[0] === method && item[2] === 'query')?.[1];
      if (!Array.isArray(page?.ids) || !Number.isInteger(page.total) || typeof page.queryState !== 'string' ||
          page.position !== items.size || (queryState !== undefined && queryState !== page.queryState)) {
        throw new Error(`Could not inventory Stalwart ${kind} principals consistently.`);
      }
      queryState = page.queryState;
      if (!page.ids.length && items.size === page.total) return [...items.values()];
      if (!page.ids.length) throw new Error(`Could not complete the Stalwart ${kind} inventory.`);
      const pageResponse = await callStalwartJmap([[getMethod,
        { accountId: 'b', ids: page.ids, properties }, 'get']]);
      const data = pageResponse.find(item => item[0] === getMethod && item[2] === 'get')?.[1];
      if (!Array.isArray(data?.list) || data.list.length !== page.ids.length || data.notFound?.length) {
        throw new Error(`Could not inventory Stalwart ${kind} principals.`);
      }
      for (const item of data.list as StalwartPrincipal[]) {
        if (typeof item.id !== 'string' || typeof item.name !== 'string' || !item.name ||
            items.has(item.id) || !page.ids.includes(item.id)) {
          throw new Error(`Unexpected Stalwart ${kind} principal.`);
        }
        items.set(item.id, item);
      }
      if (items.size === page.total) return [...items.values()];
      if (items.size > page.total) throw new Error(`Unexpected Stalwart ${kind} inventory size.`);
    }
  }

  type Principal = { kind: PrincipalKind; id: string; name: string; protected: boolean };
  const domainNames = new Map<string, string>();
  const protectedDomainIds = new Set<string>();
  const inventoryByKind = await Promise.all(principalKinds.map(listPrincipals));
  const domainPrincipals = inventoryByKind[0];
  for (const principal of domainPrincipals) {
    domainNames.set(principal.id, principal.name);
    if ([principal.name, ...Object.keys(principal.aliases ?? {})].some(isRevletDomain)) {
      protectedDomainIds.add(principal.id);
    }
  }
  const principals: Principal[] = [];
  for (const [index, kind] of principalKinds.entries()) {
    if (kind === 'Domain') continue;
    for (const item of inventoryByKind[index]) {
      const assignedDomain = item.domainId && domainNames.get(item.domainId);
      const name = item.emailAddress || (assignedDomain ? `${item.name}@${assignedDomain}` : item.name);
      const aliases = Object.entries(item.aliases ?? {});
      const aliasDomainIds = aliases.flatMap(([, value]) => typeof value === 'object' && value?.domainId ? [value.domainId] : []);
      const protectedPrincipal = normalized(item.name) === normalized(stalwart.adminUser) ||
        normalized(name) === normalized(stalwart.adminUser) ||
        Boolean(item.domainId && protectedDomainIds.has(item.domainId)) ||
        [name, ...aliases.map(([key]) => key)].some(address => isRevletDomain(addressDomain(address))) ||
        aliasDomainIds.some(id => protectedDomainIds.has(id));
      if (!protectedPrincipal && !assignedDomain && !name.includes('@')) {
        throw new Error(`Could not determine the domain of a Stalwart ${kind} principal.`);
      }
      if (protectedPrincipal) {
        if (item.domainId) protectedDomainIds.add(item.domainId);
        for (const id of aliasDomainIds) protectedDomainIds.add(id);
      }
      principals.push({ kind, id: item.id, name, protected: protectedPrincipal });
    }
  }
  for (const item of domainPrincipals) {
    principals.push({ kind: 'Domain', id: item.id, name: item.name, protected: protectedDomainIds.has(item.id) });
  }
  principals.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  const protectedIdentities = identities.filter(identity => isRevletDomain(addressDomain(identity))).sort();
  const targetIdentities = identities.filter(identity => !isRevletDomain(addressDomain(identity))).sort();

  const inventory = {
    firebaseProject: values.project, sesRegion: region, stalwartHost: new URL(stalwart.baseUrl).host,
    firestore: { documents, protectedCollection: 'system' }, firebaseAuthUids: users,
    ses: { targets: targetIdentities, protected: protectedIdentities, protectedConfigurationSet: sesConfigurationSet },
    stalwart: principals,
  };
  const digest = createHash('sha256').update(JSON.stringify(inventory)).digest('hex');
  console.log(JSON.stringify({ ...inventory, digest }, null, 2));
  if (!values.confirm) return;
  if (values.inventory !== digest) throw new Error('Inventory changed. Review the new dry-run digest.');

  // Delete leaf principals before removing their domains (unlinking DkimSignature objects on Domains if needed).
  for (const kind of ['MailingList', 'Account', 'Domain'] as const) {
    const ids = principals.filter(principal => principal.kind === kind && !principal.protected).map(principal => principal.id);
    for (const id of ids) {
      const method = `x:${kind}/set`;
      let response = await callStalwartJmap([[method, { accountId: 'b', destroy: [id] }, 'delete']]);
      let result = response.find(item => item[0] === method && item[2] === 'delete')?.[1];
      if (kind === 'Domain' && result?.notDestroyed?.[id]?.type === 'objectIsLinked' && Array.isArray(result.notDestroyed[id].linkedObjects)) {
        const byObject = new Map<string, string[]>();
        for (const linked of result.notDestroyed[id].linkedObjects as Array<{ object?: string; id?: string }>) {
          if (linked?.object === 'DkimSignature' && typeof linked.id === 'string' && linked.id) {
            const list = byObject.get(linked.object) ?? [];
            list.push(linked.id);
            byObject.set(linked.object, list);
          }
        }
        for (const [objKind, objIds] of byObject) {
          const unlinkMethod = `x:${objKind}/set`;
          await callStalwartJmap([[unlinkMethod, { accountId: 'b', destroy: objIds }, 'unlink']]);
        }
        response = await callStalwartJmap([[method, { accountId: 'b', destroy: [id] }, 'delete']]);
        result = response.find(item => item[0] === method && item[2] === 'delete')?.[1];
      }
      if (!result?.destroyed?.includes(id) && result?.notDestroyed?.[id]?.type !== 'notFound') {
        throw new Error(`Could not delete Stalwart ${kind} principal.`);
      }
    }
  }
  for (const identity of targetIdentities) {
    const response = await callAwsSesV2Api('DELETE', `/v2/email/identities/${encodeURIComponent(identity)}`);
    if (!response.ok && response.status !== 404) throw new Error('Could not delete an SES identity.');
  }
  // Use the reviewed paths so records created after inventory are outside the deletion set.
  for (const path of [...documents].sort((a, b) => b.split('/').length - a.split('/').length)) {
    await adminDb.doc(path).delete();
  }
  for (let index = 0; index < users.length; index += 1000) {
    const result = await adminAuth.deleteUsers(users.slice(index, index + 1000));
    if (result.failureCount) throw new Error('Could not delete all reviewed Firebase Auth users.');
  }
  console.log('Clean-slate reset complete.');
}

main().catch(error => {
  console.error(error instanceof Error && /^(Firebase project|Set REVLET|Could not|Unexpected|SES pagination|Inventory changed)/.test(error.message)
    ? error.message : 'Clean-slate reset stopped. Run a new inventory before retrying.');
  process.exitCode = 1;
});

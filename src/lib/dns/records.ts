import { log } from '@/lib/observability/logger';
import { actionFailure } from '@/lib/security/api-error';
import { assertStepUpMfa, verifyUserOrgAccess } from '@/app/actions/auth-helper';
import { cfFetch } from './cloudflare-client';
import { adminDb } from '@/firebase/admin';
import { enforceRateLimit } from '@/lib/security/rate-limit';
import { fetchAllZoneRecords, logDnsAuditEvent } from './shared';
import { recordSignature, sanitizeDNSRecordsForFirestore } from './snapshots';

const ALLOWED_RECORD_TYPES = new Set([
  'A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SRV', 'CAA', 'PTR', 'SPF', 'TLSA', 'HTTPS', 'SVCB', 'URI', 'LOC', 'NAPTR',
]);

export const PROXIABLE_RECORD_TYPES = new Set(['A', 'AAAA', 'CNAME']);

function validateAndNormalizeDnsRecord(record: any): Record<string, any> {
  const type = String(record?.type || '').toUpperCase().trim();
  if (!ALLOWED_RECORD_TYPES.has(type)) {
    throw new Error(`Unsupported DNS record type "${type || 'unknown'}".`);
  }
  const name = String(record?.name || '').trim();
  if (!name || name.length > 255) {
    throw new Error('DNS record name is required and must be 255 characters or fewer.');
  }
  const content = String(record?.content || '').trim();
  if (!content && !(record?.data && typeof record.data === 'object')) {
    throw new Error('DNS record content is required.');
  }

  let ttl = 1;
  if (record?.ttl !== undefined && record?.ttl !== null && record?.ttl !== 'Auto' && record?.ttl !== '1' && record?.ttl !== 1) {
    const parsedTtl = parseInt(String(record.ttl), 10);
    if (Number.isNaN(parsedTtl) || parsedTtl < 60 || parsedTtl > 86400) {
      throw new Error('TTL must be Auto (1) or between 60 and 86400 seconds.');
    }
    ttl = parsedTtl;
  }

  const proxied = PROXIABLE_RECORD_TYPES.has(type) ? Boolean(record?.proxied) : false;

  const payload: Record<string, any> = {
    type,
    name,
    ttl,
    proxied,
  };
  if (record?.data && typeof record.data === 'object' && !Array.isArray(record.data)) {
    payload.data = record.data;
  } else {
    payload.content = content;
  }

  if (type === 'MX' || type === 'SRV') {
    const rawPrio = record?.priority;
    const parsedPriority =
      rawPrio === undefined || rawPrio === null || rawPrio === ''
        ? 10
        : parseInt(String(rawPrio), 10);
    if (Number.isNaN(parsedPriority) || parsedPriority < 0 || parsedPriority > 65535) {
      throw new Error('Priority must be an integer between 0 and 65535.');
    }
    payload.priority = parsedPriority;
  }

  if (typeof record?.comment === 'string' && record.comment.trim()) {
    payload.comment = record.comment.trim().slice(0, 200);
  }

  return payload;
}

export async function listDNSRecords(idToken: string, orgId: string, zoneId: string) {
  if (!zoneId) return { success: false, error: 'No Zone ID provided' };
  try {
    const verified = await verifyUserOrgAccess(idToken, orgId, zoneId, ['DNS: Read', 'DNS: Edit', 'DNS: Admin']);
    let allRecords: any[] = [];
    let page = 1;
    let totalPages = 1;

    while (page <= totalPages && page <= 50) { // Paginate up to 5,000 records
      const data = await cfFetch(`/zones/${zoneId}/dns_records?per_page=100&page=${page}`, {}, verified.cfToken);
      if (Array.isArray(data.result)) {
        allRecords.push(...data.result);
      }
      totalPages = data.result_info?.total_pages || 1;
      page++;
    }

    return {
      success: true,
      isComplete: page > totalPages,
      data: allRecords.map((r: any) => {
        const item: any = {
          id: r.id,
          type: r.type,
          name: r.name,
          content: r.content,
          ttl: r.ttl === 1 ? 'Auto' : r.ttl.toString(),
          proxied: Boolean(r.proxied),
        };
        if (typeof r.priority === 'number' && !isNaN(r.priority)) {
          item.priority = r.priority;
        }
        return item;
      })
    };
  } catch (error: any) {
    return actionFailure(error, 'Failed to list domain settings', 'dns-service');
  }
}

export async function createDNSRecord(idToken: string, orgId: string, zoneId: string, record: any) {
  if (!zoneId) return { success: false, error: 'No Zone ID provided' };
  try {
    const verified = await verifyUserOrgAccess(idToken, orgId, zoneId, ['DNS: Edit', 'DNS: Admin']);

    // Rate limit: 30 DNS mutations per minute per UID
    const dnsRl = await enforceRateLimit({ key: `dns:${verified.uid}`, limit: 30, windowSec: 60, bucket: 'dns' });
    if (!dnsRl.allowed) {
      return { success: false, error: `Rate limited. Retry after ${dnsRl.retryAfterSec} seconds.` };
    }

    const payload = validateAndNormalizeDnsRecord(record);

    const data = await cfFetch(`/zones/${zoneId}/dns_records`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }, verified.cfToken);

    await logDnsAuditEvent({
      orgId,
      actorUid: verified.uid,
      actorEmail: verified.email,
      action: 'DNS_RECORD_CREATED',
      zoneId,
      target: `${payload.type} ${payload.name}`,
      metadata: { recordId: data.result?.id, ttl: payload.ttl, proxied: payload.proxied },
    });

    return { success: true, data: data.result };
  } catch (error: any) {
    return actionFailure(error, 'Failed to apply domain setting', 'dns-service');
  }
}

export async function updateDNSRecord(
  idToken: string,
  orgId: string,
  zoneId: string,
  recordId: string,
  record: any,
  expectedPrevious?: {
    type?: string;
    name?: string;
    content?: string;
    ttl?: string | number;
    proxied?: boolean;
    priority?: number;
  }
) {
  if (!zoneId || !recordId) return { success: false, error: 'Missing Zone ID or Record ID' };
  try {
    const verified = await verifyUserOrgAccess(idToken, orgId, zoneId, ['DNS: Edit', 'DNS: Admin']);

    // Rate limit: 30 DNS mutations per minute per UID
    const dnsRl = await enforceRateLimit({ key: `dns:${verified.uid}`, limit: 30, windowSec: 60, bucket: 'dns' });
    if (!dnsRl.allowed) {
      return { success: false, error: `Rate limited. Retry after ${dnsRl.retryAfterSec} seconds.` };
    }

    // Stale-change drift guard: verify the live provider record still matches what the user reviewed
    if (expectedPrevious) {
      const liveRes = await cfFetch(`/zones/${zoneId}/dns_records/${recordId}`, {}, verified.cfToken);
      const liveRec = liveRes?.result;
      if (!liveRec) {
        return {
          success: false,
          error: 'Record no longer exists at Cloudflare. Refresh DNS records before editing.',
        };
      }
      if (recordSignature(liveRec) !== recordSignature(expectedPrevious)) {
        return {
          success: false,
          error:
            'DRIFT_DETECTED: This DNS record was modified externally since you loaded it. Refresh and review the latest values before publishing.',
        };
      }
    }

    const payload = validateAndNormalizeDnsRecord(record);

    const data = await cfFetch(`/zones/${zoneId}/dns_records/${recordId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }, verified.cfToken);

    await logDnsAuditEvent({
      orgId,
      actorUid: verified.uid,
      actorEmail: verified.email,
      action: 'DNS_RECORD_UPDATED',
      zoneId,
      target: `${payload.type} ${payload.name}`,
      metadata: { recordId, ttl: payload.ttl, proxied: payload.proxied },
    });

    return { success: true, data: data.result };
  } catch (error: any) {
    return actionFailure(error, 'Failed to update domain setting', 'dns-service');
  }
}

export async function deleteDNSRecord(idToken: string, orgId: string, zoneId: string, recordId: string) {
  if (!zoneId || !recordId) return { success: false, error: 'Missing Zone ID or Record ID' };
  try {
    const verified = await verifyUserOrgAccess(idToken, orgId, zoneId, ['DNS: Edit', 'DNS: Admin']);

    // Rate limit: 30 DNS mutations per minute per UID
    const dnsRl = await enforceRateLimit({ key: `dns:${verified.uid}`, limit: 30, windowSec: 60, bucket: 'dns' });
    if (!dnsRl.allowed) {
      return { success: false, error: `Rate limited. Retry after ${dnsRl.retryAfterSec} seconds.` };
    }

    const data = await cfFetch(`/zones/${zoneId}/dns_records/${recordId}`, {
      method: 'DELETE',
    }, verified.cfToken);

    await logDnsAuditEvent({
      orgId,
      actorUid: verified.uid,
      actorEmail: verified.email,
      action: 'DNS_RECORD_DELETED',
      zoneId,
      target: recordId,
    });

    return { success: true, data: data.result };
  } catch (error: any) {
    return actionFailure(error, 'Failed to remove domain setting', 'dns-service');
  }
}

const IMPORT_SUPPORTED_TYPES = new Set([
  'A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SRV', 'CAA', 'PTR', 'SPF', 'TLSA', 'HTTPS', 'SVCB', 'URI', 'LOC', 'NAPTR'
]);

const IMPORT_PROXY_TYPES = new Set(['A', 'AAAA', 'CNAME']);

function tokenizeBindLine(line: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let inQuote = false;
  let escape = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && inQuote) {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inQuote = !inQuote;
      cur += ch;
      continue;
    }
    if (!inQuote && ch === ';') {
      break; // Comment outside quotes
    }
    if (!inQuote && /\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function unfoldBindLines(rawText: string): Array<{ lineNum: number; text: string }> {
  const rawLines = rawText.split(/\r?\n/);
  const unfolded: Array<{ lineNum: number; text: string }> = [];
  let acc = '';
  let startLine = 1;
  let parenDepth = 0;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (parenDepth === 0) startLine = i + 1;

    let inQuote = false;
    let escape = false;
    let cleaned = '';
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (escape) {
        cleaned += ch;
        escape = false;
        continue;
      }
      if (ch === '\\' && inQuote) {
        cleaned += ch;
        escape = true;
        continue;
      }
      if (ch === '"') {
        inQuote = !inQuote;
        cleaned += ch;
        continue;
      }
      if (!inQuote && ch === ';') break;
      if (!inQuote && ch === '(') {
        parenDepth++;
        cleaned += ' ';
        continue;
      }
      if (!inQuote && ch === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
        cleaned += ' ';
        continue;
      }
      cleaned += ch;
    }

    acc = acc ? `${acc} ${cleaned.trim()}` : cleaned.trim();
    if (parenDepth === 0) {
      if (acc.trim()) unfolded.push({ lineNum: startLine, text: acc.trim() });
      acc = '';
    }
  }
  if (acc.trim()) unfolded.push({ lineNum: startLine, text: acc.trim() });
  return unfolded;
}

function expandBindName(rawName: string, origin: string): string {
  const cleanOrigin = origin.replace(/\.$/, '').trim();
  if (!rawName || rawName === '@') return cleanOrigin;
  if (rawName.endsWith('.')) return rawName.replace(/\.$/, '');
  return cleanOrigin ? `${rawName}.${cleanOrigin}` : rawName;
}

export async function importZoneFileRecords(
  idToken: string,
  orgId: string,
  zoneId: string,
  zoneFileText: string,
  proxyAllImported = false,
  stepUpToken?: string
) {
  if (!zoneId || !zoneFileText?.trim()) {
    return { success: false, error: 'Zone file is empty.' };
  }
  if (zoneFileText.length > 262_144) {
    return { success: false, error: 'Zone file exceeds the 256 KB safety limit. Split the file into smaller imports.' };
  }
  try {
    const verified = await verifyUserOrgAccess(idToken, orgId, zoneId, ['DNS: Edit', 'DNS: Admin']);

    // Rate limit: 5 zone imports per minute per UID
    const importRl = await enforceRateLimit({ key: `dns-import:${verified.uid}`, limit: 5, windowSec: 60, bucket: 'dns-import' });
    if (!importRl.allowed) {
      return { success: false, error: `Rate limited. Retry after ${importRl.retryAfterSec} seconds.` };
    }

    assertStepUpMfa(verified.uid, stepUpToken);

    const boundOrigin = (verified.orgData?.cloudflareZoneName || verified.orgData?.domain || '')
      .toLowerCase()
      .replace(/\.$/, '')
      .trim();
    let currentOrigin = boundOrigin;
    let defaultTtl = 1;
    let lastOwnerName = currentOrigin;

    const unfolded = unfoldBindLines(zoneFileText);
    const posts: any[] = [];
    const diagnostics: Array<{ line: number; status: 'queued' | 'skipped' | 'error'; message: string }> = [];

    for (const { lineNum, text } of unfolded) {
      const tokens = tokenizeBindLine(text);
      if (tokens.length === 0) continue;

      const directive = tokens[0].toUpperCase();
      if (directive === '$ORIGIN' && tokens[1]) {
        const candidateOrigin = tokens[1].toLowerCase().replace(/\.$/, '').trim();
        if (
          boundOrigin &&
          candidateOrigin !== boundOrigin &&
          !candidateOrigin.endsWith(`.${boundOrigin}`)
        ) {
          diagnostics.push({
            line: lineNum,
            status: 'error',
            message: `Rejected out-of-zone $ORIGIN "${candidateOrigin}" (bound zone is "${boundOrigin}").`,
          });
          continue;
        }
        currentOrigin = candidateOrigin;
        lastOwnerName = currentOrigin;
        continue;
      }
      if (directive === '$TTL' && tokens[1] && /^\d+$/.test(tokens[1])) {
        const parsed = parseInt(tokens[1], 10);
        defaultTtl = parsed >= 60 ? parsed : 1;
        continue;
      }
      if (directive.startsWith('$')) continue;

      let cursor = 0;
      let ownerToken = tokens[0];
      if (
        ownerToken.toUpperCase() === 'IN' ||
        /^\d+$/.test(ownerToken) ||
        IMPORT_SUPPORTED_TYPES.has(ownerToken.toUpperCase())
      ) {
        ownerToken = lastOwnerName;
      } else {
        ownerToken = expandBindName(ownerToken, currentOrigin);
        lastOwnerName = ownerToken;
        cursor = 1;
      }

      let ttl = defaultTtl;
      while (cursor < tokens.length) {
        const t = tokens[cursor];
        if (/^\d+$/.test(t)) {
          const parsed = parseInt(t, 10);
          ttl = parsed >= 60 ? parsed : 1;
          cursor++;
        } else if (t.toUpperCase() === 'IN' || t.toUpperCase() === 'CH' || t.toUpperCase() === 'HS') {
          cursor++;
        } else {
          break;
        }
      }

      const type = (tokens[cursor] || '').toUpperCase();
      cursor++;
      if (type === 'SOA') {
        diagnostics.push({ line: lineNum, status: 'skipped', message: 'SOA record skipped.' });
        continue;
      }
      if (!IMPORT_SUPPORTED_TYPES.has(type)) {
        diagnostics.push({ line: lineNum, status: 'skipped', message: `Unsupported record type: ${type || 'unknown'}.` });
        continue;
      }

      const rest = tokens.slice(cursor);
      if (rest.length === 0) {
        diagnostics.push({ line: lineNum, status: 'error', message: `Missing content for ${type} record.` });
        continue;
      }

      const payload: any = {
        type,
        name: ownerToken,
        ttl,
        proxied: proxyAllImported && IMPORT_PROXY_TYPES.has(type),
      };

      if (type === 'MX') {
        const prio = parseInt(rest[0], 10);
        if (!isNaN(prio) && rest.length >= 2) {
          payload.priority = prio;
          payload.content = expandBindName(rest[1], currentOrigin);
        } else {
          payload.priority = 10;
          payload.content = expandBindName(rest[0], currentOrigin);
        }
      } else if (type === 'SRV') {
        if (rest.length < 4) {
          diagnostics.push({ line: lineNum, status: 'error', message: 'Malformed SRV record (expected priority weight port target).' });
          continue;
        }
        const srvPrio = parseInt(rest[0], 10);
        const srvWeight = parseInt(rest[1], 10);
        const srvPort = parseInt(rest[2], 10);
        payload.data = {
          priority: Number.isNaN(srvPrio) ? 10 : srvPrio,
          weight: Number.isNaN(srvWeight) ? 0 : srvWeight,
          port: Number.isNaN(srvPort) ? 0 : srvPort,
          target: expandBindName(rest[3], currentOrigin),
        };
      } else if (type === 'CAA') {
        if (rest.length < 3) {
          diagnostics.push({ line: lineNum, status: 'error', message: 'Malformed CAA record (expected flags tag value).' });
          continue;
        }
        const caaFlags = parseInt(rest[0], 10);
        payload.data = {
          flags: Number.isNaN(caaFlags) ? 0 : caaFlags,
          tag: rest[1].replace(/^"|"$/g, ''),
          value: rest.slice(2).join(' ').replace(/^"|"$/g, ''),
        };
      } else if (type === 'TXT') {
        // Concatenate adjacent quoted TXT character-strings cleanly
        payload.content = rest
          .map((seg) => (seg.startsWith('"') && seg.endsWith('"') ? seg.slice(1, -1) : seg))
          .join('');
      } else if (type === 'CNAME' || type === 'NS' || type === 'PTR') {
        payload.content = expandBindName(rest[0], currentOrigin);
      } else {
        payload.content = rest.join(' ').replace(/\.$/, '');
      }

      posts.push(payload);
      diagnostics.push({ line: lineNum, status: 'queued', message: `${type} ${ownerToken}` });
    }

    if (posts.length === 0) {
      return {
        success: false,
        error: 'No valid DNS records found in zone file.',
        data: { created: 0, failed: 0, diagnostics },
      };
    }
    if (posts.length > 500) {
      return {
        success: false,
        error: `Zone file contains ${posts.length} records, exceeding the 500-record per-import safety limit.`,
        data: { created: 0, failed: 0, diagnostics: diagnostics.slice(0, 50) },
      };
    }

    // Create a pre-import safety snapshot before applying bulk records
    try {
      const { records: liveBefore, isComplete: beforeComplete } = await fetchAllZoneRecords(zoneId, verified.cfToken);
      const cleanBefore = sanitizeDNSRecordsForFirestore(liveBefore);
      await adminDb.collection('organizations').doc(orgId).collection('dns_snapshots').add({
        createdAt: new Date().toISOString(),
        reason: `Pre-import backup (${posts.length} records queued)`,
        zoneId,
        domain: boundOrigin,
        schemaVersion: 2,
        isComplete: beforeComplete,
        recordCount: cleanBefore.length,
        records: cleanBefore,
        createdById: verified.uid,
      });
    } catch (snapErr) {
      log('warn', '[DNS Import] Pre-import snapshot warning:', { action: 'records', error: snapErr });
    }

    let created = 0;
    let failed = 0;
    const errors: string[] = [];

    for (let i = 0; i < posts.length; i += 50) {
      const chunk = posts.slice(i, i + 50);
      try {
        const batchRes = await cfFetch(
          `/zones/${zoneId}/dns_records/batch`,
          {
            method: 'POST',
            body: JSON.stringify({ posts: chunk }),
          },
          verified.cfToken
        );
        const createdBatch = Array.isArray(batchRes.result?.posts) ? batchRes.result.posts.length : chunk.length;
        created += createdBatch;
      } catch {
        for (const rec of chunk) {
          try {
            await cfFetch(
              `/zones/${zoneId}/dns_records`,
              { method: 'POST', body: JSON.stringify(rec) },
              verified.cfToken
            );
            created++;
          } catch (recErr: any) {
            failed++;
            errors.push(`${rec.type} ${rec.name}: DNS provider rejected this record.`);
          }
        }
      }
    }

    await logDnsAuditEvent({
      orgId,
      actorUid: verified.uid,
      actorEmail: verified.email,
      action: 'DNS_ZONE_FILE_IMPORTED',
      zoneId,
      target: boundOrigin || zoneId,
      metadata: { created, failed, totalParsed: posts.length },
    });

    return {
      success: created > 0 || failed === 0,
      data: {
        created,
        failed,
        diagnostics: diagnostics.slice(0, 50),
        errors: errors.slice(0, 10),
      },
      ...(created === 0 && failed > 0 ? { error: errors[0] || 'All imported records were rejected by Cloudflare.' } : {}),
    };
  } catch (error: any) {
    return actionFailure(error, 'Zone file import failed.', 'dns-service');
  }
}

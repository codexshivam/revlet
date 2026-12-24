import { createHash, randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { adminDb } from '@/firebase/admin';
import { enforceRateLimit } from '@/lib/security/rate-limit';
import { verifyMailInternalSecret } from '@/lib/security/mail-internal-auth';
import { accessRef } from '@/lib/mail-mcp';
import { refreshDecision, effectiveScopes, isLiveToken, matchesMailbox, readPolicy, scopes } from '@/lib/mail-mcp-policy';
import { sendingLimits, resolveOrgPlanTier } from '@/lib/revenuecat-plans';
import { calculateRollingQuota } from '@/lib/mail-internal';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const owner = { orgId: id, uid: id, email: z.email().toLowerCase(), issuedAt: z.number().int().positive() };
const oauth = z.object({ clientId: id, resource: z.url(), refreshHash: hash });
const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('verify'), hash }),
  z.object({ action: z.literal('refresh'), hash, previous: hash, oauth }),
  z.object({ action: z.literal('list'), ...owner }),
  z.object({ action: z.literal('revoke'), ...owner, id: z.uuid() }),
  z.object({
    action: z.literal('create'), ...owner, hash, name: z.string().trim().min(1).max(80), scopes,
    days: z.union([z.literal(30), z.literal(90), z.literal(365), z.literal('oauth'), z.null()]),
    allowSend: z.boolean(), oauth: oauth.optional(),
  }),
]);

function reply(data: object, status = 200) {
  return NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(req: NextRequest) {
  if (!await verifyMailInternalSecret(req)) return reply({}, 401);
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return reply({}, 400);
  const input = parsed.data;
  const tokens = adminDb.collection('mcpTokens');
  try {
    const limit = await enforceRateLimit({
      bucket: 'mailMcp', key: input.action === 'refresh' ? input.previous : input.action === 'verify' ? input.hash : input.orgId + ':' + input.uid,
      limit: input.action === 'verify' ? 120 : 30, windowSec: 60,
    });
    if (!limit.allowed) return reply({}, 429);
    return await adminDb.runTransaction(async tx => {
      const now = Date.now();
      let record: FirebaseFirestore.DocumentSnapshot | undefined;
      if (input.action === 'verify') {
        record = await tx.get(tokens.doc(input.hash));
        if (!record.exists) record = (await tx.get(tokens.where('accessHash', '==', input.hash).limit(1))).docs[0];
      } else if (input.action === 'refresh') {
        record = (await tx.get(tokens.where('refreshHistory', 'array-contains', input.previous).limit(1))).docs[0];
      }
      const credential = record?.data();
      const useCredential = input.action === 'verify' || input.action === 'refresh';
      if (useCredential && !isLiveToken(credential, now)) return reply({}, 401);
      const { orgId, uid, email } = useCredential ? credential! : input;
      const settings = accessRef(orgId);
      const org = settings.parent.parent!;
      const [tenant, user, config] = await tx.getAll(org, org.collection('mailUsers').doc(uid), settings);
      const createdAt = useCredential ? credential!.createdAt : input.issuedAt;
      if (!matchesMailbox({ email, createdAt }, tenant.data(), user.data())) return reply({}, 401);
      const policy = readPolicy(config.get('policy'), config.exists);

      if (input.action === 'refresh') {
        const grant = credential!;
        const decision = refreshDecision(grant, input.oauth.clientId, input.oauth.resource, input.previous, now);
        if (decision === 'invalid') return reply({}, 401);
        if (decision === 'revoke') {
          tx.update(record!.ref, { revokedAt: now, ownerKey: null, expireAt: new Date(now + 86_400_000) });
          return reply({}, 401);
        }
        if (effectiveScopes(grant.scopes, policy).length !== grant.scopes.length) return reply({}, 403);
        const accessUntil = Math.min(grant.expiresAt, now + 3600_000);
        tx.update(record!.ref, { accessHash: input.hash, accessUntil, refreshHash: input.oauth.refreshHash,
          refreshHistory: [...grant.refreshHistory, input.oauth.refreshHash] });
        return reply({ scopes: grant.scopes, expiresIn: Math.floor((accessUntil - now) / 1000) });
      }
      if (input.action === 'verify') {
        if (credential!.clientId && (credential!.accessHash !== input.hash || !(credential!.accessUntil > now))) return reply({}, 401);
        const granted = effectiveScopes(credential!.scopes, policy);
        if (!granted.length) return reply({}, 403);
        const data = tenant.data()!;
        const usage = await calculateRollingQuota(data);
        const limits = sendingLimits(data);
        return reply({ grantHash: record!.id, orgId, userId: uid, email, policy, scopes: granted, expiresAt: credential!.expiresAt, quota: {
          plan: resolveOrgPlanTier(data),
          dailyRemaining: Math.max(0, limits.dailyLimit - usage.dailySentCount),
          monthlyRemaining: Math.max(0, limits.monthlyLimit - usage.monthlySentCount),
        } });
      }

      const ownerKey = createHash('sha256').update(JSON.stringify([orgId, uid, email])).digest('hex');
      const owned = (await tx.get(tokens.where('ownerKey', '==', ownerKey))).docs
        .filter(doc => doc.get('uid') === uid && doc.get('orgId') === orgId && doc.get('email') === email);
      if (input.action === 'revoke') {
        const token = owned.find(doc => doc.get('id') === input.id);
        if (!token) return reply({}, 404);
        tx.update(token.ref, { revokedAt: now, ownerKey: null, expireAt: new Date(now + 86_400_000) });
        return reply({ ok: true });
      }
      const active = owned.filter(doc => isLiveToken(doc.data(), now) &&
        matchesMailbox({ email, createdAt: doc.get('createdAt') }, tenant.data(), user.data()));
      if (input.action === 'list') {
        return reply({ policy, tokens: active.map(doc => {
          const { id, name, scopes, createdAt, expiresAt } = doc.data();
          return { id, name, scopes, createdAt, expiresAt };
        }) });
      }
      if (effectiveScopes(input.scopes, policy).length !== input.scopes.length ||
          (input.scopes.includes('mail:send') && !input.allowSend)) return reply({}, 403);
      if (active.length >= 20) return reply({}, 409);
      if (Boolean(input.oauth) !== (input.days === 'oauth')) return reply({}, 400);
      const expiresAt = input.days === 'oauth' ? now + 30 * 86_400_000 : input.days ? now + input.days * 86_400_000 : null;
      const tokenId = randomUUID();
      tx.create(tokens.doc(input.hash), {
        ...(input.oauth ? { ...input.oauth, accessHash: input.hash, accessUntil: now + 3600_000,
          refreshHistory: [input.oauth.refreshHash] } : {}),
        ownerKey, id: tokenId, orgId, uid, email, name: input.name, scopes: [...new Set(input.scopes)],
        createdAt: now, revokedAt: null, expiresAt,
        ...(expiresAt ? { expireAt: new Date(expiresAt) } : {}),
      });
      return reply({ id: tokenId, expiresAt });
    });
  } catch {
    return reply({}, 503);
  }
}

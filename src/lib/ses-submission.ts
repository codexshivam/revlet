import { createHmac, timingSafeEqual } from 'node:crypto';

export const MAX_SES_RECIPIENTS = 50;
const validId = /^[a-zA-Z0-9_-]{1,128}$/;

export function createSesSubmissionMarker(orgId: string, submissionId: string, secret: string) {
  if (!validId.test(orgId) || !validId.test(submissionId)) throw new Error('Invalid SES submission identifiers.');
  const payload = `v2.${orgId}.${submissionId}`;
  return `${payload}.${createHmac('sha256', secret).update(`ses:${payload}`).digest('hex')}`;
}

export function readSesSubmissionMarker(value: unknown, secret: string, legacyOrg?: string) {
  if (typeof value !== 'string' || !secret) return null;
  const current = /^v2\.([a-zA-Z0-9_-]{1,128})\.([a-zA-Z0-9_-]{1,128})\.([a-f0-9]{64})$/.exec(value);
  const legacy = legacyOrg && /^([a-zA-Z0-9_-]{1,128})\.([a-f0-9]{64})$/.exec(value);
  const orgId = current?.[1] || legacyOrg;
  const submissionId = current?.[2] || (legacy ? legacy[1] : null);
  const signature = current?.[3] || (legacy ? legacy[2] : null);
  if (!orgId || !submissionId || !signature) return null;
  const authenticated = current ? `ses:v2.${orgId}.${submissionId}` : `ses:${orgId}:${submissionId}`;
  const expected = createHmac('sha256', secret).update(authenticated).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex')) ? { orgId, submissionId } : null;
}

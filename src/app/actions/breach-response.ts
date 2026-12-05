'use server';

import { FieldValue } from 'firebase-admin/firestore';
import { adminAuth, adminDb } from '@/firebase/admin';
import { verifyUserOrgAccess } from '@/app/actions/auth-helper';
import { sendRevletAlertEmail } from '@/lib/revlet-alerts';

export type SecurityIncidentCategory = 'mfa_lockout_spike' | 'rate_limit_abuse' | 'bulk_export' | 'unauthorized_access' | 'data_exfiltration';
export type SecurityIncidentStatus = 'draft' | 'investigating' | 'confirmed' | 'resolved' | 'false_positive';

interface RecordIncidentInput {
  category: SecurityIncidentCategory;
  dataTypes: string[];
  affectedCount: number;
  details: Record<string, unknown>;
}

/**
 * T10 — Record a security incident draft for human review.
 * Only super-admin or Security Admin can record incidents.
 * Does NOT auto-notify authorities/users — human decision only.
 */
export async function recordSecurityIncident(
  idToken: string,
  orgId: string,
  input: RecordIncidentInput
) {
  try {
    const auth = await verifyUserOrgAccess(idToken, orgId, undefined, ['Security: Admin', 'Org: Admin']);
    if (!auth.isOwner) {
      return { success: false, error: 'Only organization owners can record security incidents.' };
    }

    const now = new Date();
    const docRef = adminDb.collection('securityIncidents').doc();
    await docRef.set({
      orgId,
      category: input.category,
      dataTypes: input.dataTypes,
      affectedCount: input.affectedCount,
      status: 'draft' as SecurityIncidentStatus,
      detectedAt: now.toISOString(),
      discoveredAt: now.toISOString(),
      notifiedAuthorityAt: null,
      notifiedSubjectsAt: null,
      details: input.details,
      recordedBy: auth.uid,
      recordedByEmail: auth.email,
      timestamp: FieldValue.serverTimestamp(),
    });

    // Alert the owner email (non-fatal)
    void (async () => {
      try {
        await sendRevletAlertEmail({
          to: auth.email || orgId,
          subject: `[Revlet Security] Incident Draft Recorded: ${input.category}`,
          title: 'Security Incident Draft',
          subtitle: 'Revlet Platform',
          summaryLines: [
            `A security incident draft has been recorded and requires review.`,
          ],
          details: [
            { label: 'Category', value: input.category },
            { label: 'Status', value: 'Draft (awaiting review)' },
            { label: 'Affected count', value: String(input.affectedCount) },
            { label: 'Recorded at', value: now.toISOString() },
          ],
        });
      } catch {
        // Non-fatal
      }
    })();

    return { success: true, data: { id: docRef.id } };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to record incident.' };
  }
}

export async function getSecurityIncidents(idToken: string, orgId: string) {
  try {
    const auth = await verifyUserOrgAccess(idToken, orgId, undefined, ['Security: Admin', 'Org: Admin']);
    if (!auth.isOwner) {
      return { success: false, error: 'Only organization owners can view security incidents.' };
    }

    const snap = await adminDb
      .collection('securityIncidents')
      .where('orgId', '==', orgId)
      .orderBy('detectedAt', 'desc')
      .limit(50)
      .get();

    return {
      success: true,
      data: snap.docs.map((d) => ({
        id: d.id,
        ...d.data(),
      })),
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to fetch incidents.' };
  }
}

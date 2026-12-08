import { actionFailure } from '@/lib/security/api-error';
import { adminDb } from '@/firebase/admin';
import { verifyUserOrgAccess } from '@/app/actions/auth-helper';
import { validateAndSanitizeInput } from '@/lib/security/sanitize';
import { logMailAuditEvent } from '@/lib/mail-internal';
import { toIsoSafe } from './shared';

export interface MailOrgUnit {
  id: string;
  name: string;
  path: string;
  description: string;
  createdAt: string;
}

const MAX_ORG_UNITS_PER_ORG = 50;

export async function listMailOrgUnits(idToken: string, orgId: string) {
  if (!orgId) return { success: false, error: 'Missing organization ID.' };
  try {
    await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Read', 'Email: Add', 'Email: Admin']);
    const snap = await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailOrgUnits')
      .orderBy('name', 'asc')
      .get();

    const units: MailOrgUnit[] = snap.docs.map((doc) => {
      const d = doc.data();
      return {
        id: doc.id,
        name: d.name || '',
        path: d.path || `/${d.name || ''}`,
        description: d.description || '',
        createdAt: toIsoSafe(d.createdAt),
      };
    });

    return { success: true, data: units };
  } catch (error: any) {
    return actionFailure(error, 'Failed to load Organizational Units.', 'email-service');
  }
}

export async function createMailOrgUnit(
  idToken: string,
  orgId: string,
  payload: { name: string; description?: string }
) {
  if (!orgId) return { success: false, error: 'Missing organization ID.' };
  try {
    const { uid, email } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);

    const nameCheck = validateAndSanitizeInput(payload.name || '', 'Organizational Unit name', {
      required: true,
      maxLength: 48,
    });
    if (!nameCheck.isValid) {
      return { success: false, error: nameCheck.error };
    }

    const cleanName = nameCheck.sanitized.replace(/^\/+|\/+$/g, '').trim();
    if (!cleanName || !/^[A-Za-z0-9 _./-]+$/.test(cleanName)) {
      return {
        success: false,
        error: 'Unit name may only contain letters, numbers, spaces, hyphens, underscores, or slashes.',
      };
    }

    const descCheck = validateAndSanitizeInput(payload.description || '', 'Description', {
      required: false,
      maxLength: 160,
    });
    if (!descCheck.isValid) {
      return { success: false, error: descCheck.error };
    }

    const ouPath = `/${cleanName}`;
    const colRef = adminDb.collection('organizations').doc(orgId).collection('mailOrgUnits');

    const allOusSnap = await colRef.get();
    if (allOusSnap.size >= MAX_ORG_UNITS_PER_ORG) {
      return {
        success: false,
        error: `Maximum limit of ${MAX_ORG_UNITS_PER_ORG} Organizational Units reached.`,
      };
    }

    const duplicate = allOusSnap.docs.some(
      (doc) => (doc.data().path || '').toLowerCase() === ouPath.toLowerCase()
    );
    if (duplicate) {
      return { success: false, error: `Organizational Unit "${ouPath}" already exists.` };
    }

    const now = new Date().toISOString();
    const docRef = await colRef.add({
      name: cleanName,
      path: ouPath,
      description: descCheck.sanitized,
      createdAt: now,
    });

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: 'MAIL_OU_CREATED',
      target: ouPath,
    });

    return {
      success: true,
      data: {
        id: docRef.id,
        name: cleanName,
        path: ouPath,
        description: descCheck.sanitized,
        createdAt: now,
      },
    };
  } catch (error: any) {
    return actionFailure(error, 'Failed to create Organizational Unit.', 'email-service');
  }
}

export async function deleteMailOrgUnit(idToken: string, orgId: string, ouId: string) {
  if (!orgId || !ouId) return { success: false, error: 'Missing parameters.' };
  try {
    const { uid, email } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
    const ouRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailOrgUnits')
      .doc(ouId);

    const ouDoc = await ouRef.get();
    if (!ouDoc.exists) {
      return { success: false, error: 'Organizational Unit not found.' };
    }

    const ouPath = ouDoc.data()?.path;

    // Reassign any users or groups in this OU back to "/"
    if (ouPath) {
      const [usersSnap, groupsSnap] = await Promise.all([
        adminDb
          .collection('organizations')
          .doc(orgId)
          .collection('mailUsers')
          .where('orgUnitPath', '==', ouPath)
          .get(),
        adminDb
          .collection('organizations')
          .doc(orgId)
          .collection('mailGroups')
          .where('orgUnitPath', '==', ouPath)
          .get(),
      ]);

      const refsToUpdate = [...usersSnap.docs.map((d) => d.ref), ...groupsSnap.docs.map((d) => d.ref)];
      const CHUNK_SIZE = 400;
      for (let i = 0; i < refsToUpdate.length; i += CHUNK_SIZE) {
        const batch = adminDb.batch();
        for (const ref of refsToUpdate.slice(i, i + CHUNK_SIZE)) {
          batch.update(ref, { orgUnitPath: '/' });
        }
        await batch.commit();
      }
      await ouRef.delete();
    } else {
      await ouRef.delete();
    }

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: 'MAIL_OU_DELETED',
      target: ouPath || ouId,
    });

    return { success: true };
  } catch (error: any) {
    return actionFailure(error, 'Failed to delete Organizational Unit.', 'email-service');
  }
}

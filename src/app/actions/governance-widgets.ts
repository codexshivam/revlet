"use server"

import { FieldValue } from "firebase-admin/firestore"
import { adminDb } from "@/firebase/admin"
import { verifyUserOrgAccess } from "@/app/actions/auth-helper"
import { getRetentionDays } from "@/lib/compliance"

export async function getGovernanceSnapshot(token: string, orgId: string) {
  const access = await verifyUserOrgAccess(token, orgId, undefined, ["Email: Admin", "Email: Read"])
  const org = adminDb.collection("organizations").doc(orgId)
  const [settings, dmarc, tls] = await Promise.all([
    org.get(),
    org.collection("dmarcDailyStats").orderBy("date", "desc").limit(30).get(),
    org.collection("tlsRptDailyStats").orderBy("date", "desc").limit(30).get(),
  ])
  if (!settings.exists) throw new Error("Workspace unavailable")
  return {
    canEdit: access.isOwner,
    retention: Number(settings.get("mailQuarantineRetentionDays") || getRetentionDays("mailQuarantine")),
    dmarc: dmarc.docs.map(doc => ({
      date: String(doc.get("date")),
      total: Number(doc.get("totalCount") || 0),
      passed: Number(doc.get("passCount") || 0),
    })),
    tls: tls.docs.map(doc => ({
      date: String(doc.get("date")),
      passed: Number(doc.get("total_successful_sessions") || 0),
      failed: Number(doc.get("total_failure_sessions") || 0),
    })),
  }
}

export async function saveQuarantineRetention(token: string, orgId: string, days: number) {
  const access = await verifyUserOrgAccess(token, orgId)
  if (!access.isOwner || ![30, 60, 90, 180].includes(days)) {
    return { success: false }
  }
  const org = adminDb.collection("organizations").doc(orgId)
  const batch = adminDb.batch()
  batch.update(org, { mailQuarantineRetentionDays: days, updatedAt: FieldValue.serverTimestamp() })
  batch.set(org.collection("teamAuditLogs").doc(), {
    action: "org.update_quarantine_retention",
    orgId,
    actorUid: access.uid,
    details: { mailQuarantineRetentionDays: days },
    timestamp: FieldValue.serverTimestamp(),
    createdAt: new Date().toISOString(),
  })
  await batch.commit()
  return { success: true }
}

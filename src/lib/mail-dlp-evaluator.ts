import {inspectionRequired,inspectMessage,type HeldFile,type InspectedMessage} from '@/lib/mail-inspection';
import { dangerousAttachment } from '@/lib/attachment-safety';
import { adminDb } from '@/firebase/admin';
import { logMailAuditEvent as emitSiemAuditEvent } from '@/lib/mail-internal';
import { resolveOrgPlanTier } from '@/lib/revenuecat-plans';
import { persistQuarantine as reportQuarantinedMessage } from '@/lib/mail-quarantine';
import sanitizeHtml from 'sanitize-html';
import { Worker } from 'node:worker_threads';

export interface GovernancePolicyBundle {
  legalHolds: Array<{
    id: string;
    matterName: string;
    custodianEmails: string[];
    holdAllMailboxes: boolean;
    status: string;
  }>;
  dlpRules: Array<{
    id: string;
    name: string;
    patternType: 'ssn' | 'credit_card' | 'api_key' | 'keyword' | 'regex';
    patternValue: string;
    action: 'quarantine' | 'block' | 'warn_audit';
    enabled: boolean;
  }>;
  transportRules: Array<{
    id: string;
    name: string;
    ruleType: 'append_disclaimer' | 'moderate_external' | 'sandbox_urls' | 'block_attachment_ext';
    configValue: string;
    enabled: boolean;
  }>;
  fetchedAt: number;
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
async function matchesDlpRule(
  rule: GovernancePolicyBundle['dlpRules'][number],
  combinedText: string
): Promise<boolean | null> {
  if (rule.patternType === 'ssn') {
    return /\b\d{3}-\d{2}-\d{4}\b/.test(combinedText);
  }
  if (rule.patternType === 'credit_card') {
    return /\b(?:\d[ -]*?){13,16}\b/.test(combinedText);
  }
  if (rule.patternType === 'api_key') {
    return /\b(AKIA[0-9A-Z]{16}|sk_live_[0-9a-zA-Z]{16,}|AIza[0-9A-Za-z\-_]{35})\b/.test(combinedText);
  }
  if (rule.patternType === 'keyword' && rule.patternValue) {
    return combinedText.toLowerCase().includes(rule.patternValue.toLowerCase());
  }
  return false;
}

export async function evaluateOutboundGovernance(input: {
  orgId: string;
  actorUid: string;
  senderEmail: string;
  recipients: string[];
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyText: string;
  bodyHtml: string;
  inspectionText?: string;
  rawMime?:string;
  attachments?: Array<HeldFile & {filenameVerified?:boolean}>;
}): Promise<{
  allowed: boolean;
  quarantined?: boolean;
  policyUnavailable?: boolean;
  blockReason?: string;
  bodyText: string;
  bodyHtml: string;
}> {
  const org = adminDb.collection('organizations').doc(input.orgId);
  const orgSnap = await org.get();
  if (!orgSnap.exists) throw new Error('Organization unavailable');
  if (input.attachments?.some(dangerousAttachment)) {
    await emitSiemAuditEvent({ orgId: input.orgId, actorUid: input.actorUid,
      action: 'ATTACHMENT_BLOCKED', target: input.senderEmail });
    return { allowed: false, blockReason: 'Executable or misleading attachment blocked.',
      bodyText: input.bodyText, bodyHtml: input.bodyHtml };
  }
  let original:InspectedMessage|undefined;
  if (inspectionRequired()) {
    try {
      const inspected=await inspectMessage(input);
      if (!inspected.clean) {
        await emitSiemAuditEvent({orgId:input.orgId,actorUid:input.actorUid,action:'MALWARE_BLOCKED',target:input.senderEmail});
        return {allowed:false,blockReason:'Blocked by malware protection.',bodyText:input.bodyText,bodyHtml:input.bodyHtml};
      }
      original=inspected.saved;
    } catch {
      return {allowed:false,policyUnavailable:true,blockReason:'Content scanning unavailable. Try again later.',bodyText:input.bodyText,bodyHtml:input.bodyHtml};
    }
  }
  const isPaidPlan = resolveOrgPlanTier(orgSnap.data()) === 'pro';
  const [rules, transport] = await Promise.all([
    isPaidPlan ? org.collection('mailDlpRules').where('enabled', '==', true).get() : Promise.resolve(null),
    org.collection('mailTransportRules').where('enabled', '==', true).get(),
  ]);
  const policy = {
    dlpRules: (rules?.docs || []).map(d => d.data() as GovernancePolicyBundle['dlpRules'][number]),
    transportRules: transport.docs.map(d => d.data() as GovernancePolicyBundle['transportRules'][number]),
  };
  const normalizedHtml = sanitizeHtml(input.bodyHtml, { allowedTags: [], allowedAttributes: {} });
  const decodedHtml = normalizedHtml.replace(/&(?:amp|lt|gt|quot|#(?:x[0-9a-f]+|\d+));/gi, entity => {
    if (entity.startsWith('&#')) {
      const value = entity.slice(2, -1);
      const code = value[0].toLowerCase() === 'x' ? parseInt(value.slice(1), 16) : Number(value);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\ufffd';
    }
    return ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' })[entity.toLowerCase()] ?? entity;
  });
  const combined = `${input.subject}\n${input.bodyText}\n${decodedHtml}\n${input.inspectionText || ''}`.replace(/&nbsp;|\u00a0/gi, ' ');

  const quarantineUnavailable = {
    allowed: false, policyUnavailable: true,
    blockReason: 'Quarantine storage is temporarily unavailable. Please try again.',
    bodyText: input.bodyText, bodyHtml: input.bodyHtml,
  };

  // 1. Transport: Attachment extension blocking & External recipient moderation
  const senderDomain = (input.senderEmail.split('@')[1] || '').toLowerCase().trim();
  for (const tr of policy.transportRules) {
    if (!tr.enabled) continue;
    if (tr.ruleType === 'block_attachment_ext' && tr.configValue && input.attachments?.length) {
      const blockedExts = tr.configValue
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const hit = input.attachments.find((att) =>
        att.filenameVerified === false || blockedExts.some((ext) => att.name.normalize('NFKC').trim().replace(/[. ]+$/, '').toLowerCase().endsWith(ext))
      );
      if (hit) {
        const stored = await reportQuarantinedMessage({
          orgId: input.orgId,
          sender: input.senderEmail,
          recipients: input.recipients,
          to: input.to,
          cc: input.cc,
          bcc: input.bcc,
          subject: input.subject,
          snippet: input.bodyText.slice(0, 140),
          bodyText: input.bodyText,
          bodyHtml: input.bodyHtml,
          attachments: input.attachments?.map(({name,type})=>({name,type})), original,
          reason: 'ATTACHMENT_POLICY',
          matchedRule: `${tr.name} (${hit.name})`,
          score: 100,
        }).then(() => true, () => false);
        if (!stored) return quarantineUnavailable;
        return {
          allowed: false,
          quarantined: true,
          blockReason: `Blocked by Transport Rule "${tr.name}": attachment "${hit.name}" is prohibited.`,
          bodyText: input.bodyText,
          bodyHtml: input.bodyHtml,
        };
      }
    } else if (tr.ruleType === 'moderate_external' && senderDomain) {
      const allowedExternalDomains = tr.configValue
        ? tr.configValue
            .split(',')
            .map((s) => s.trim().toLowerCase().replace(/^@/, ''))
            .filter(Boolean)
        : [];
      const externalRecipients = input.recipients.filter((r) => {
        const rDom = (r.split('@')[1] || '').toLowerCase().trim();
        return rDom && rDom !== senderDomain && !allowedExternalDomains.includes(rDom);
      });
      if (externalRecipients.length > 0) {
        const stored = await reportQuarantinedMessage({
          orgId: input.orgId,
          sender: input.senderEmail,
          recipients: input.recipients,
          to: input.to,
          cc: input.cc,
          bcc: input.bcc,
          subject: input.subject,
          snippet: input.bodyText.slice(0, 140),
          bodyText: input.bodyText,
          bodyHtml: input.bodyHtml,
          attachments: input.attachments?.map(({name,type})=>({name,type})), original,
          reason: 'DLP',
          matchedRule: `${tr.name} (External Moderation)`,
          score: 90,
        }).then(() => true, () => false);
        if (!stored) return quarantineUnavailable;
        return {
          allowed: false,
          quarantined: true,
          blockReason: `Message held in quarantine for administrator moderation by rule "${tr.name}".`,
          bodyText: input.bodyText,
          bodyHtml: input.bodyHtml,
        };
      }
    }
  }

  // 2. DLP Inspection
  const regexRules = policy.dlpRules.filter(rule => rule.enabled && rule.patternType === 'regex');
  const regexMatches = regexRules.length ? await new Promise<boolean[] | null>(resolve => {
    const worker = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads');
       try { parentPort.postMessage(workerData.patterns.map(p => !!p && new RegExp(p, 'i').test(workerData.text))); }
       catch { parentPort.postMessage(null); }`,
      { eval: true, workerData: { patterns: regexRules.map(r => r.patternValue), text: combined }, resourceLimits: { maxOldGenerationSizeMb: 32 } });
    let settled = false;
    const timer = setTimeout(() => finish(null), 1500);
    function finish(value: boolean[] | null) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      resolve(value);
    }
    worker.once('message',finish); worker.once('error',() => finish(null)); worker.once('exit',() => finish(null));
  }) : [];
  for (const dlp of policy.dlpRules) {
    if (!dlp.enabled) continue;
    const matched = dlp.patternType === 'regex' ? regexMatches?.[regexRules.indexOf(dlp)] ?? null : await matchesDlpRule(dlp, combined).catch(() => null);
    if (matched === null) return { ...quarantineUnavailable, blockReason: 'DLP verification unavailable. Try again.' };
    if (matched) {
      if (dlp.action === 'block' || dlp.action === 'quarantine') {
        const stored = await reportQuarantinedMessage({
          orgId: input.orgId,
          sender: input.senderEmail,
          recipients: input.recipients,
          to: input.to,
          cc: input.cc,
          bcc: input.bcc,
          subject: input.subject,
          snippet: input.bodyText.slice(0, 140),
          bodyText: input.bodyText,
          bodyHtml: input.bodyHtml,
          attachments: input.attachments?.map(({name,type})=>({name,type})), original,
          reason: 'DLP',
          releaseBlocked:dlp.action==='block',matchedRule: dlp.name,
          score: 98,
        }).then(() => true, () => false);
        if (!stored) return quarantineUnavailable;
        return {
          allowed: false,
          quarantined: dlp.action === 'quarantine',
          blockReason: `Message ${dlp.action === 'quarantine' ? 'quarantined' : 'blocked'} by DLP policy "${dlp.name}".`,
          bodyText: input.bodyText,
          bodyHtml: input.bodyHtml,
        };
      }
      await emitSiemAuditEvent({
        orgId: input.orgId,
        actorUid: input.actorUid,
        actorEmail: input.senderEmail,
        action: 'DLP_WARNING_TRIGGERED',
        target: dlp.name,
        metadata: { recipientCount: input.recipients.length },
      });
    }
  }

  // 3. Transport: Disclaimer & External Link Hardening (rel="noopener noreferrer")
  let nextText = input.bodyText;
  let nextHtml = input.bodyHtml;
  for (const tr of policy.transportRules) {
    if (!tr.enabled) continue;
    if (tr.ruleType === 'append_disclaimer' && tr.configValue) {
      nextText = `${nextText}\n\n---\n${tr.configValue}`;
      const footer = `<hr style="border:none;border-top:1px solid #e2e8f0;margin:16px 0;"/><p style="font-size:11px;color:#64748b;">${escapeHtmlText(tr.configValue)}</p>`;
      const end = /<\/(?:body|html)\s*>/i;
      nextHtml = end.test(nextHtml) ? nextHtml.replace(end, tag => footer + tag) : nextHtml + footer;
    } else if (tr.ruleType === 'sandbox_urls') {
      // Adds rel="noopener noreferrer" link hardening attributes to external anchors
      nextHtml = nextHtml.replace(
        /<a\s+([^>]*href=["']https?:\/\/[^"']+["'][^>]*)>/gi,
        '<a data-revlet-hardened-link="1" rel="noopener noreferrer" $1>'
      );
    }
  }

  return {
    allowed: true,
    bodyText: nextText,
    bodyHtml: nextHtml,
  };
}

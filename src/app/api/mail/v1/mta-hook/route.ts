import { recordEvent } from '@/lib/mail-event-store';
import { log } from '@/lib/observability/logger';
import { loadRuntimeSecret } from '@/lib/security/secret-loader';
import { createSesSubmissionMarker, MAX_SES_RECIPIENTS } from '@/lib/ses-submission';
import sanitizeHtml from 'sanitize-html';
import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { simpleParser, type ParsedMail, type AddressObject } from 'mailparser';
import MailComposer from 'nodemailer/lib/mail-composer';
import { adminDb } from '@/firebase/admin';
import { POST as reserveQuota } from '../quota/route';
import { matchesBearer, updateDevices } from '@/lib/mail-app-passwords';
import { evaluateOutboundGovernance } from '@/lib/mail-dlp-evaluator';

function reject(status: number, enhanced_status: string, message: string) {
  return Response.json({ action: 'reject', response: { status, enhanced_status, message } });
}
const unavailable = () => reject(451, '4.3.0', 'Temporary policy service error');

const smtpMessageLimit = 512 * 1024;
const smtpHookLimit = 5 * 1024 * 1024;
function addresses(field?: AddressObject | AddressObject[]) {
  return (Array.isArray(field) ? field : field ? [field] : []).flatMap(group => group.value.map(v => v.address).filter((v): v is string => !!v));
}

async function inspectParts(mail: ParsedMail, depth = 0, budget = { count: 0, bytes: 0 }) {
  const attachments: Array<{ name: string; type: string; filenameVerified: boolean }> = [];
  const nested: string[] = [];
  let preserveMime = false;
  for (const part of mail.attachments) {
    budget.count++;
    budget.bytes += part.size;
    if (budget.count > 256 || budget.bytes > smtpMessageLimit * 8 || depth > 6) throw new Error('MIME nesting limit');
    const unnamedInline = !part.filename && part.contentType.startsWith('image/') && (part.contentDisposition === 'inline' || !!part.cid);
    if (!unnamedInline) attachments.push({ name: part.filename || '', type: part.contentType, filenameVerified: !!part.filename });
    if (/^(text\/calendar|application\/(?:x-)?(?:pkcs7|pgp))/.test(part.contentType)) preserveMime = true;
    if (part.contentType === 'message/rfc822') {
      const child = await simpleParser(part.content, { skipImageLinks: true });
      const inside = await inspectParts(child, depth + 1, budget);
      nested.push(child.subject || '', child.text || '', sanitizeHtml(child.html || '', { allowedTags: [], allowedAttributes: {} }), ...inside.nested);
      attachments.push(...inside.attachments);
      preserveMime = true;
    }
  }
  return { attachments, nested, preserveMime };
}

export async function POST(req: Request) {
  if (!matchesBearer(req.headers.get('authorization'), process.env.STALWART_MTA_HOOK_SECRET)) {
    log('warn', 'Unauthorized mta-hook request', { action: 'mail.mta-hook' });
    return new Response(null, { status: 401 });
  }
  try {
    const { context, envelope, message } = await req.json();
    const ports = (process.env.STALWART_SUBMISSION_PORTS || '465').split(',').filter(Boolean).map(Number);
    if (String(context?.stage || '').toLowerCase() !== 'data') return Response.json({ action: 'accept' });
    if (!ports.includes(context.server?.port)) return context.sasl?.login ? unavailable() : Response.json({ action: 'accept' });
    const proxyPorts = (process.env.STALWART_TLS_TERMINATED_PORTS || '').split(',').filter(Boolean).map(Number);
    if (!context.sasl?.login || (!context.tls && !proxyPorts.includes(context.server.port)))
      return reject(550, '5.7.1', 'Authenticated TLS submission required');
    const login = String(context.sasl.login).trim().toLowerCase();
    const parts = login.split('@');
    if (parts.length !== 2 || !/^[a-z0-9.-]+$/.test(parts[1])) return reject(550, '5.7.1', 'Unknown mailbox');
    const binding = await adminDb.collection('mailDomainBindings').doc(parts[1]).get();
    if (!binding.exists) return reject(550, '5.7.1', 'Unknown organization');
    const org = adminDb.collection('organizations').doc(binding.get('orgId'));
    const [orgDoc, primaryUsers] = await Promise.all([org.get(), org.collection('mailUsers').where('primaryEmail', '==', login).limit(2).get()]);
    const users = primaryUsers.empty ? await org.collection('mailUsers').where('aliases', 'array-contains', login).limit(2).get() : primaryUsers;
    if (users.size !== 1) return reject(550, '5.7.1', 'Unknown mailbox');
    if (orgDoc.get('mailOutboundPaused')) return reject(451, '4.7.1', 'Outbound mail is paused');
    const user = users.docs[0];
    const primary = String(user.get('primaryEmail')).trim().toLowerCase();
    const access = await updateDevices(org.id, user.id, 'list');
    if (!access.imapPopAllowed || !access.devices.length) return reject(550, '5.7.1', 'External mail access suspended');
    const sender = String(envelope.from?.address || '').toLowerCase();
    if (![primary, ...(user.get('aliases') || [])].some(v => String(v).toLowerCase() === sender)) {
      const shared = await org.collection('mailSharedMailboxes').where('email', '==', sender).get();
      if (!shared.docs.some(d => d.get('delegates')?.some((v: {email: string; accessLevel: string}) =>
        v.email.toLowerCase() === primary && ['SEND_AS','FULL_ACCESS'].includes(v.accessLevel))))
        return reject(550, '5.7.1', 'Unauthorized sender');
    }
    const recipients = envelope.to.map((v: {address: string}) => v.address);
    if (!recipients.length || recipients.length > MAX_SES_RECIPIENTS) return reject(550, '5.5.3', 'Invalid recipient count');
    const headers: [string,string][] = message.headers;
    if (headers.some(([name]) => name.toLowerCase() === 'x-revlet-submission' || name.toLowerCase().startsWith('x-ses-')))
      return reject(550, '5.7.1', 'Reserved submission header');
    const raw = headers.map(([name,value]) => name + ':' + value.trimEnd()).join('\r\n') + '\r\n\r\n' + message.contents;
    if (Buffer.byteLength(raw) > smtpMessageLimit) return reject(552, '5.3.4', 'Message exceeds external submission size limit');
    const parsed = await simpleParser(raw, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
    if (headers.filter(([n]) => n.toLowerCase() === 'from').length !== 1 || parsed.from?.value.length !== 1 ||
      parsed.from.value[0].address?.toLowerCase() !== sender) return reject(550, '5.7.1', 'Unauthorized From header');
    const text = parsed.text || '', html = parsed.html || '';
    const inspection = await inspectParts(parsed);
    const visible = [...addresses(parsed.to), ...addresses(parsed.cc)].map(v => v.toLowerCase());
    const submissionId = 'smtp_' + createHash('sha256').update(JSON.stringify([org.id, primary, parsed.messageId || null, [...recipients].sort(), raw])).digest('hex');
    const gov = await evaluateOutboundGovernance({ orgId: org.id, actorUid: user.id, senderEmail: sender,
      recipients, subject: parsed.subject || '', bodyText: text, bodyHtml: html,
      rawMime:raw,inspectionText: inspection.nested.join('\n'), attachments: [
        ...inspection.attachments, ...parsed.attachments.map(a=>({name:a.filename||'attachment',type:a.contentType,
          cid:a.cid,disposition:a.contentDisposition==='inline'?'inline' as const:'attachment' as const,content:a.content}))],
      to: addresses(parsed.to), cc: addresses(parsed.cc), bcc: recipients.filter((v: string) => !visible.includes(v.toLowerCase())) });
    if (!gov.allowed) await recordEvent(org.id, {
      channel: 'SMTP', traceId: submissionId, eventId: gov.policyUnavailable ? 'unavailable' : 'policy',
      sender, recipients: recipients.filter((address: string) => visible.includes(address.toLowerCase())),
      status: gov.policyUnavailable ? 'Policy unavailable' : gov.quarantined ? 'Quarantined' : 'Rejected',
      at: new Date().toISOString(),
    });
    if (!gov.allowed) return gov.policyUnavailable ? unavailable() : reject(550, '5.7.1', 'Message blocked by organization policy');
    const modifications: Array<Record<string, unknown>> = [];
    const preserveMime = inspection.preserveMime || /^Content-Type:\s*(?:multipart\/(?:signed|encrypted)|text\/calendar|application\/(?:x-)?(?:pkcs7|pgp))/im.test(raw);
    if (!preserveMime && ((text && text !== gov.bodyText) || (html && html !== gov.bodyHtml) || (!text && !html && gov.bodyText))) {
      const mime = await new MailComposer({ text: text || !html ? gov.bodyText : undefined, html: html ? gov.bodyHtml : undefined,
        attachments: parsed.attachments.map(a => ({ filename: a.filename, content: a.content, contentType: a.contentType,
          cid: a.cid, contentDisposition: a.contentDisposition === 'inline' ? 'inline' : 'attachment' })) }).compile().build();
      const split = mime.indexOf('\r\n\r\n');
      if (split < 0) return unavailable();
      const rebuilt = await simpleParser(mime, { skipImageLinks: true, skipHtmlToText: true, skipTextToHtml: true });
      for (const name of ['MIME-Version', 'Content-Type', 'Content-Transfer-Encoding', 'Content-Disposition', 'Content-ID']) {
        const existing = headers.filter(([n]) => n.toLowerCase() === name.toLowerCase());
        for (let index = existing.length; index > 0; index--) modifications.push({ type: 'deleteHeader', name, index });
        const field = rebuilt.headerLines.find(h => h.key === name.toLowerCase());
        if (field) modifications.push({ type: 'addHeader', name, value: field.line.slice(name.length + 1).trim().replace(/\r?\n[ \t]+/g, ' ') });
      }
      modifications.push({ type: 'replaceContents', value: mime.subarray(split + 4).toString() });
    }
    if (Buffer.byteLength(JSON.stringify(modifications)) > smtpHookLimit - 1024) return reject(552,'5.3.4','Modified message exceeds hook size limit');
    const secret = (await loadRuntimeSecret('REVLET_MAIL_INTERNAL_SECRET')).current;
    if (!secret || !context.queue?.id) return unavailable();
    const quota = await reserveQuota(new NextRequest('https://localhost/api/mail/v1/quota', { method: 'POST',
      headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: org.id, fromEmail: sender, ownerEmail: primary, smtpQueueId: context.queue.id, actorUid: user.id, submissionId, recipients, visibleRecipients: visible, messageId: parsed.messageId, recipientCount: recipients.length }) }));
    if (!quota.ok) {
      if (quota.status!==429) return unavailable();
      const denial=await quota.json();
      return denial.smtpCode===553 ? reject(553,'5.7.1','Sender or destination unavailable') :
        reject(451,'4.7.1','Outbound quota unavailable');
    }
    const reservation = await quota.json();
    if (reservation.idempotentReplay && reservation.submissionRecord?.smtpQueueId !== context.queue.id) {
      if (reservation.submissionRecord?.providerConfirmed) return Response.json({ action: 'discard' });
      return reject(451,'4.3.0','Previous submission awaits provider confirmation');
    }
    modifications.push({ type: 'addHeader', name: 'X-Revlet-Submission', value: createSesSubmissionMarker(org.id, submissionId, secret) });
    return Response.json({ action: 'accept', modifications });
  } catch { return unavailable(); }
}

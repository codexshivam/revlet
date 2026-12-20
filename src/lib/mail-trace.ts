export const sources = ['security', 'events', 'outbound', 'quarantine', 'audit'] as const;
export type Source = typeof sources[number];
export type TraceRow = {
  id: string;
  eventKey?: string;
  at: string;
  sender: string;
  channel: string;
  evidence?: [string,string][];
  status: string;
  recipients: { address: string; status: string; events: { at: string; label: string }[] }[];
};

const events = new Map([
  ['Delivery', 'Accepted by remote server'], ['Send', 'Accepted for sending'],
  ['DeliveryDelay', 'Deferred'], ['Bounce', 'Bounced'], ['Reject', 'Rejected'],
  ['Complaint', 'Complaint received'],
]);

const states = new Map([
  ['queued', 'Queued'], ['submitted', 'Submitted'], ['failed', 'Failed'],
  ['delivered', 'Delivery reported'], ['partial', 'Partial'], ['pending', 'Pending'],
  ['quarantined', 'Quarantined'], ['released', 'Released'], ['release_pending', 'Release pending'],
  ['release_failed', 'Release failed'], ['deleted', 'Deleted'],
]);

// Only return explicitly permitted fields. Older envelopes do not distinguish Bcc.
export function projectTrace(source: Source, id: string, data: Record<string, any>): TraceRow {
  if (source === 'events') {
    const evidence: [string,string][] = [];
    for (const [field, label] of Object.entries({ messageId:'Message ID', providerId:'Provider ID', smtp:'SMTP',
      spf:'SPF', dkim:'DKIM', dmarc:'DMARC', tls:'TLS', scan:'Scan', attempt:'Attempt', ruleId:'Rule', server:'Server' })) {
      if (data[field] != null) evidence.push([label, String(data[field])]);
    }
    return { eventKey: id, id: data.traceId, at: data.at, channel: data.channel, sender: data.sender, status: data.status, evidence,
      recipients: data.recipients.map((address: string) => ({ address, status: data.status, events: [] })) };
  }
  const at = source === 'quarantine' ? data.receivedAt : data.createdAt;
  if (source === 'security') return {
    id, at, sender: data.actorEmail, channel: data.category, status:data.status, recipients:[],
    evidence: data.messageId ? [['Mailbox message ID',data.messageId]] : [],
  };
  if (source === 'audit') return {
    id, at, sender: data.actorEmail || data.actorUid || 'System', channel: 'Audit',
    status: /^[A-Z0-9_]{1,80}$/.test(data.action) ? data.action : 'Activity', recipients: [],
  };
  if (source === 'quarantine') return {
    id, at, sender: data.sender, channel: data.rspamd ? 'Inbound filter' : 'Outbound policy',
    status: data.rspamd?.action === 'reject' ? 'Rejected' : states.get(data.status) || 'Unknown',
    recipients: [],
  };
  const visible: string[] = Array.isArray(data.visibleRecipients) ? data.visibleRecipients : [];
  const history: any[] = Array.isArray(data.deliveryEvents) ? data.deliveryEvents : [];
  return {
    id, at, sender: data.fromEmail, channel: data.smtpQueueId ? 'SMTP' : 'Mail API',
    status: states.get(data.deliveryState || data.submissionStatus) || 'Unknown',
    recipients: visible.flatMap((address, index) => {
      if (typeof address !== 'string' || !data.recipients?.includes(address)) return [];
      const entry = data.recipientStatus?.find((x: any) => x.email === address);
      const status = entry?.providerEvent === 'Delivery' && entry.state === 'delivered'
        ? 'Accepted by remote server' : entry?.providerEvent === 'DeliveryDelay' && entry.state === 'queued'
        ? 'Deferred' : states.get(entry?.state || data.submissionStatus) || 'Unknown';
      return [{ address, status, events: history.flatMap(event => {
        const label = events.get(event.kind);
        return label && event.indexes.includes(index) ? [{ at: event.at as string, label }] : [];
      }).sort((a, b) => a.at.localeCompare(b.at)) }];
    }),
  };
}

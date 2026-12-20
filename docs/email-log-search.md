# Email Log Search

Open **Admin Center → Email logs** at `/services/email/logs` for the selected organization. Delivery events use a seven-day rolling window, independent of quota counters. Start with a sender, visible recipient, trace ID, provider ID or normalized message ID. Search is exact and ignores case. Narrow by channel, status and local time within the selected window. Expand a row and choose **Show trace** to remove other filters and see the related events newest first. Continue to older batches when offered.

A reservation records quota authorization. Submission indicates a handoff. Remote acceptance is the receiving server’s response and says nothing about inbox placement. Only authoritative local mailbox writes should produce “Delivered locally”. Missing evidence is unknown. Mail imported into a mailbox is not a new SMTP delivery.

## Authorization and data

- Organization-wide Email Admin, Help Desk Admin, Security Admin and Compliance Admin permissions allow delivery diagnostics. Owners and organization administrators inherit access. Specific-domain roles are denied pending narrower query support. Access is checked on every page. Searches are throttled and audited without the search string.
- The Pro quarantine and audit views require Security Admin or Compliance Admin access or inherited authority. They show redacted records. The outbound submissions view can inspect older quota records. Recipient details are hidden for legacy records without explicit To/Cc visibility.
- Delivery records contain identifiers, timestamps, addresses, channel, outcome and optional protocol evidence. They exclude raw SMTP responses, bodies, subjects, filenames and attachment contents. Never include user content in a provider identifier. Channel labeling is diagnostic only.
- Search reads at most four batches of 51 documents per request. A continuation cursor after an empty result means additional records are available. Message IDs can recur. Use the trace ID to follow a submission.

## Configuration order

1. Review Firestore rules and the collection index on `mailDeliveryEvents` in this repository. Deploy the server-only rules and indexes after approval. Wait for the array-contains terms plus descending at index to finish building and verify the expireAt TTL policy. Expiry is enforced at read time even before physical deletion. Review the seven-day event window and search audit retention against the organization's data policies.
2. Release the Admin Center API first. It reads the same quota, SES and Rspamd integrations as the existing mail service. Configure signed SES notifications for Send, Delivery, DeliveryDelay, Reject, Bounce and Complaint at `/api/mail/v1/sns-bounce`. Allow only the intended SNS topic ARNs using the existing topic allowlist. Preserve the signed submission marker. Verify SMTP configuration against [external client setup](external-mail-clients.md). Do not use the submission hook for inbound MX.
3. Release RevletMail next. Web, Flutter, remote MCP and scheduled dispatch share the submission path. The Flutter user agent identifies Mobile. Scheduled dispatch is labeled Scheduled regardless of originating client. Keep the internal service credential server-side. No new application credential or OAuth scope is needed. The bridge, mobile app, marketing site and migration worker should never receive the event credential.
4. For final inbound and internal outcomes, provision a separate random `REVLET_DELIVERY_EVENT_SECRET` in the Admin Center server runtime and trusted spool forwarder only. The endpoint refuses requests without it. Use an isolated credential per environment. The included forwarder targets production and must only run after release approval. Configure the installed mail server's trusted event exporter to map its final events to the contract below. The receiver does not accept arbitrary raw Stalwart hooks.
5. Confirm the trusted Rspamd integration points at the Admin Center route. The existing quarantine webhook records filter holds and rejections. A native DATA hook without a verdict is not delivery evidence. The new delivery index starts when producers are activated. There is no historical backfill.

## Inbound adapter contract

The server adapter must send only visible recipients, one per request. Omit blind copies, expanded private group members and unassigned failures. Determine visibility from trusted envelope and header processing before emitting events. Generate an opaque server trace ID per message and stable event ID per stage and attempt. Never use sender-controlled Message-ID for tenant attribution. Omit optional properties without trusted evidence.

POST JSON to `/api/mail/v1/delivery-events` over HTTPS with a bearer token. A synthetic example follows. Replace the example timestamp with the actual UTC event time.

```json
{
  "traceId": "queue-102",
  "eventId": "local-write-1",
  "channel": "MX",
  "at": "2026-12-20T10:42:00.000Z",
  "sender": "sender@example.test",
  "recipients": ["visible@tenant.test"],
  "status": "Delivered locally",
  "messageId": "102@example.test",
  "attempt": 1,
  "spf": "pass",
  "dkim": "pass",
  "dmarc": "pass",
  "tls": "TLSv1.3",
  "scan": "clean"
}
```

The [schema](../src/lib/mail-events.ts) defines accepted fields. Use MX or Internal and one of Delivered locally, Deferred, Rejected, Quarantined, Failed or Scan passed. Requests are capped at 8 KiB. Resolve ownership from the bound recipient domain. Keep each normalized event in a durable spool and feed one record to `node --import tsx scripts/forward-delivery-event.ts` in a Node 24 checkout with tsx installed. Delete the spool item only after exit code zero. HTTP 204 acknowledges new and duplicate events. Retry transient failures with backoff. Isolate malformed or expired events, review binding conflicts and alert on authentication failures. Never retry the original mail when telemetry fails.

Application telemetry runs after the response. A failed event write logs a warning and can leave a gap. Compare against provider receipts and quota history before concluding that a message was not sent. This search is not a legal archive.

## Acceptance checks

Use two isolated tenants and synthetic fixtures. Confirm access denial for revoked roles, scoped users and alternate organizations. Test To/Cc/Bcc, a policy rejection before quota, a delayed delivery followed by acceptance, replay, partial bounce, SMTP submission, scheduled delivery and the two inbound stages. Verify search expiry and audit entries. Stop the spool consumer on rollback and preserve its queue. Do not roll back enforcement or delete stored events.

# Revlet mail storage

Stalwart owns the live Cloudflare R2 blob bucket. Its metadata tracks which stored
bodies, inline images, and attachments are still referenced. Configure blob
cleanup in Stalwart and leave age-based deletion off for live blobs.

Use a separate private R2 bucket for backups. Use a 30-day lifecycle for verified
backup objects under `stalwart/`, subject to the organization's preservation
policy. The Worker does not prune archives during uploads. Measure read requests
and retrieved bytes before transitioning active mail to Infrequent Access.

Set a distinct `BACKUP_UPLOAD_SECRET` on the Worker and backup host. Upload an
encrypted archive with a unique `stalwart-<timestamp-or-id>.tar.gz.enc` name and
its hexadecimal SHA-256 in the `X-Revlet-SHA256` header. Follow the returned
`nextCursor` when listing archives. The backup job should consider only a 201
response with the expected checksum and size a successful upload.

For disaster recovery, take a consistent database backup, capture the blob
store after it, and keep Stalwart blob cleanup out of that interval. Record both
snapshots and the mail server configuration in the backup manifest. Test a
restore in isolation by opening a message and downloading its attachment.

## Verify recovery and protect live storage

- Check that the live and backup buckets have public development URLs and public
  custom domains disabled. Scope the Stalwart credential to the live bucket and
  keep backup write and restore credentials separate.
- Leave age-based expiration off for live blobs. Stalwart tracks references and
  reclaims a shared blob after the last mailbox reference is removed.
- Keep a Stalwart-side blob encryption key outside R2, with a separately
  recoverable offline copy. Before recoding existing blobs, verify that an
  isolated restore can read both the metadata and the attachment data, and that
  the new key can be restored independently. Keep keys for any retained backups
  that still depend on them.
- Each restore drill should verify the archive checksum, decrypt the archive
  using the recovery key, restore RocksDB and its matching blob snapshot into an
  isolated Stalwart instance, open a mailbox, and read a representative
  attachment. Measure the time to recover and the age of the newest restored
  message. Repeat within 28 days so the tested archive remains available under
  the documented 30-day policy.
- After those checks pass, submit the archive name and SHA-256 to
  `POST /backup/verify-restore` as `name` and `sha256`, with
  `metadataRestored: true` and `attachmentRead: true`. Authenticate with
  `BACKUP_RESTORE_SECRET`, kept separately from the upload and cron secrets.
  The authenticated Worker health response tracks backup upload freshness and
  a matching restore receipt separately. The receipt reports an external test.
- Deploy the RevletMail download update before the Worker update. RevletMail
  serves downloads after checking the live mailbox and message reference.
  The Worker returns 410 for the former download ticket endpoint.

## Verify mail service after deployment

- Configure `STALWART_AUTH_RESULTS_ID` on RevletMail to the precise auth service
  identifier stamped by the trusted ingress. Configure ingress to discard
  inbound Authentication-Results headers claiming that same identifier. Set
  `STALWART_TRUST_AUTH_RESULTS=true` only after verifying the stripping rule
  on every SMTP ingress path.
- Enable the SES event destination for Send, Delivery, DeliveryDelay, Reject,
  Bounce, and Complaint, with original message headers available in the
  notification. Preserve `X-Revlet-Submission` through the SMTP relay. Verify
  the signed webhook against an approved SNS topic with a controlled mailbox.
- Confirm ARC sealing and envelope sender rewriting on Stalwart's external
  forwarding path. Test a formatted message and a DMARC-protected message
  through an approved external member. The app's organization-level
  `mailApprovedForwardingAddresses` list controls external recipients in group
  edits. Existing provider routes need reconciliation when adopting it.
- The 21-day message policy runs against active accounts only in organizations
  explicitly marked `mailRetentionPolicy: EPHEMERAL_21D`. Review the dry-run
  counts and legal-hold behavior before setting
  `REVLET_ENABLE_EPHEMERAL_PURGE=true` on the control plane. Verify R2 cleanup in
  Stalwart after the message metadata is removed.

- For end-to-end inbound monitoring, run an external sender against a dedicated
  probe mailbox every 15 minutes. Configure the mailbox's Stalwart account ID as
  `INBOUND_PROBE_ACCOUNT_ID` and a unique synthetic subject as
  `INBOUND_PROBE_SUBJECT`. The Worker alerts if no message arrives in 30 minutes.
- Apply recursive attachment archive inspection at the trusted Stalwart scanning
  boundary. The app preserves original filenames and formats for its transport
  rules, and uses a conservative size estimate for the encoded message.

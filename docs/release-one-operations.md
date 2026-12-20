# Release 1 operations

## Lost mail and incidents

In Email logs choose Security incidents and sign-ins. Organization-wide Security Admin and Compliance Admin can investigate. Security Admin can resolve or dismiss reports. Use Manage mail protection and complete step-up to change settings. The sign-in client indicator compares a hash of the browser identifier with the last twelve recorded clients. New software versions can trigger a change. The first observation establishes a baseline. Reports contain an opaque mailbox message ID and the reporter, with no content. The webmail message menu and mobile menu offer spam and phishing reports. Moving a message to Spam through a bulk move is a folder change only.

Configure protected names, recognized sources, exact blocks, external group exceptions, recipient bursts per UTC minute and outbound pause. Recognition grants no bypass. Display-name and domain warnings are advisory. An SMTP DATA response applies to the entire envelope. A mixed-domain delivery with conflicting tenant decisions records an incident and requires recipient-specific enforcement further down the delivery path. Removing a forwarding exception updates affected groups on the mail server. Review provider failures and retry after confirming the current membership.

The private delivery endpoint at /api/mail/v1/stalwart-events accepts the authenticated native event wrapper. Limit the publisher to message-ingest.ham and message-ingest.spam. The bearer is separate from the normalized /delivery-events contract. Never use a JMAP or IMAP append as proof of delivery. The adapter resolves the account and bound domain, checks the document ID against the recent 100-message query and reads only From, To, Cc, message ID and timestamps. No address is indexed when the account is absent from visible headers. Aliases, high volume or unavailable metadata can leave a gap. Local delivery includes internal messages. Source classification requires independent evidence. Check server and provider evidence before assuming loss.

## Recovery

Initial targets are 24 hours of data loss and four hours to recover. Measure both in a complete rebuild before promising them. Lightsail snapshots run at 18:00 UTC. R2 captures start at 18:45 UTC using the existing scheduler. The first generation on installation uses the most recent window label. Each minute the private service reads up to eight source objects, writes authenticated encrypted chunks and advances an optimistic checkpoint. The daily completion receipt is written last. No operation removes live blobs. A 30-day lock and expiration apply to the mail-recovery/ prefix in revlet-mail-backups. Server snapshot retention is separate. The account owner must preserve access to alias/revlet-mail-recovery in AWS KMS, ap-south-1. The Worker receives only the public key. Loss of that KMS key prevents decryption. Assign recovery permissions to dedicated custodians. Do not grant decrypt access to the production mail host.

On a recovery workstation with authorized Wrangler and AWS profiles, use Node 24 to run the following from the Admin Center checkout. Replace the date with a completed window.

    node scripts/verify-recovery.mjs 2026-12-19 full

This reads and authenticates objects in memory. It prints aggregate counts. For a real disaster, restore the matching Lightsail snapshot to an isolated network with external mail and application callbacks blocked. Download each segment directory from the encrypted backup prefix using the daily receipt. Run the following for each segment, using an empty new destination on encrypted storage.

    node scripts/restore-blobs.mjs SEGMENT_DIRECTORY NEW_DIRECTORY EXPECTED_KMS_KEY_ARN

Use index.jsonl to reconstruct the original keys in an isolated bucket. Never write these to production during a drill. Verify counts, mailbox access, folder mapping, original message and attachment checksums. Verify the server points only to isolated databases, storage and sinks before boot. The daily snapshot and later blob capture are separate operations. Reconcile objects changed between them. Block a cutover if any referenced blob is missing. Legacy backup upload and restore monitor receipts are separate from these recovery segments.

## Scoped mailbox exports

Supply STALWART_BASE_URL, MAILBOX_ADDRESS and MAILBOX_APP_PASSWORD via a trusted runner. Supply a separate 32-byte BACKUP_ARCHIVE_KEY_BASE64 through a secret manager. Keep temporary storage encrypted. The runner requires an exact personal mailbox match. Schedule the scheduled command per account on a protected backup volume using an unused timestamped filename. A failed or changing mailbox must be retried. Preserve old archives and legal holds.

    node scripts/mailbox-recovery.mjs scheduled NEW_ARCHIVE
    node scripts/mailbox-recovery.mjs verify ARCHIVE
    node scripts/mailbox-recovery.mjs restore ARCHIVE MESSAGE_ID
    node scripts/mailbox-recovery.mjs restore ARCHIVE --all

Restores are additive into the same account and origin. Reconcile partial imports before retry. Select a snapshot to recover messages from that point. A restore will not remove newer messages. No scheduled job is installed for a user until its mailbox credential is enrolled.

## Isolated staging

With JDK 25, Firebase CLI, Node 24 and installed dependencies, start the disposable test project from revlet.

    FIREBASE_SERVICE_ACCOUNT_KEY=emulator-only firebase emulators:exec --only firestore,storage --project demo-revlet-release 'node --import tsx tests/delivery-emulator.integration.ts'
    node --import tsx --test tests/*.test.ts

The fixture seeds alpha.test and beta.test only in the emulator. It tests tenant attribution, duplicate callbacks, client denial, incorrect bindings, replayed reports and sign-in changes. For full staging add an isolated Stalwart 1.1.1 host, independent mailbox and storage credentials, a non-delivering SMTP sink and two synthetic users in each tenant. Do not reuse production credentials, DNS, billing, Redis, Firebase or delivery tokens. Run the phase acceptance cases in the workspace backlog before marking the release complete.

## Outbound inspection and quarantine

Run infrastructure/clamav/scan.py under revlet-scan.service on the mail host. Provision the systemd scan credential and Admin Center REVLET_SCAN_SECRET from the same protected value. Expose only POST /internal/mail-scan through the MX reverse proxy. Keep 8892 private and verify the proxy container address after any network recreation. Require 403 on invalid authentication and a clean result with matching digest for a harmless fixture. Check the service, proxy firewall and shared credential if submissions defer. Never bypass a failed scan. The gateway accepts up to 24 MiB per request. Large composed messages are inspected as body and individual files. Encrypted archives and scanner engine limits require separate controls.

The Admin Center stores protected moderation originals under mail-quarantine in private Firebase Storage. Preserve token encryption keys throughout retention. Only the original active primary sender can be used for release. Recheck the envelope, scan and reserve quota before submission. Sender aliases, incomplete or expired records, blocked attachments and hard policy blocks cannot be released. The release reconstructs the message and keeps blind addresses envelope-only. It does not provide byte-identical transport replay. Reconcile release_pending against provider history before taking any further action. The metadata expiry removes access to wrapped keys. Object cleanup requires a separate reconciler that respects holds. Do not set unconditional bucket expiry on this prefix.

## Staging profile checklist

Create a separate Firebase project with email sign-in, Firestore and private Storage. Apply the repository rules and indexes there. Use separate Admin Center and webmail branches with the staging project identifiers, staging Stalwart URL, new internal and event secrets, token encryption key and test-only storage. Provision an isolated scanner and set REVLET_SCAN_ORIGIN to the staging HTTPS origin before use. Restrict all delivery to an SMTP sink and deny Internet mail egress. Use synthetic messages with distinct To, Cc and Bcc recipients, an attachment and a content ID. Compare the received contents and audience after release. Disconnect only the staging scanner and confirm temporary refusal. Restore to a disposable system and measure both the recovery time and latest recovered timestamp. Record results without passwords, message bodies or signed URLs.

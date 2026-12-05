# Revlet Mail Security & Deliverability Implementation Guide

This guide covers the **Do Now**, **Do Next**, and **BIMI Support** roadmap for `revlet` (`app.revlet.me`), `revletmail` (`mail.revlet.me`), Stalwart Mail Server (`mx.revlet.me`), AWS SES, and Cloudflare DNS.

---

## Phase 1: Do Now (Core Reliability & Security)

### 1. Inbound Spam & Phishing Protection (Stalwart + Rspamd)
**Goal:** Filter inbound spam, phishing, and malware before delivery to user mailboxes, routing flagged messages to `mailQuarantine`.

1. **Stalwart / Rspamd Integration (`mx.revlet.me`):**
   - Enable Stalwart's built-in spam/phishing filter or connect Rspamd via milter/HTTP on the EC2 host (`ap-south-1`).
   - Configure actions by score threshold:
     - `score < 5.0`: Deliver normally.
     - `5.0 <= score < 10.0`: Add `X-Spam-Flag: YES` / deliver to `Junk` or `mailQuarantine`.
     - `score >= 10.0`: Reject at SMTP (`550 5.7.1`) or quarantine.
2. **Quarantine Sync (`revlet`):**
   - Ensure Stalwart's quarantine/milter webhook posts flagged metadata + bounded body preview to `revlet` (or `revletmail`) with `MAIL_INTERNAL_API_SECRET` / `STALWART_MTA_HOOK_SECRET`.
   - Store in `organizations/{orgId}/mailQuarantine/{msgId}` with `expireAt` (per-org retention).
3. **Verify:**
   - Send a GTUBE test string (`XJS*C4JDBQADN1.NSBN3*2IDNEN*GTUBE-STANDARD-ANTI-UBE-TEST-EMAIL*C.34X`) to a test mailbox → confirm it is quarantined/flagged and logged.

---

### 2. Queue Health Dashboard (SES + Stalwart Visibility)
**Goal:** Give org admins and super-admins visibility into bounce rates, complaints, deferrals, and Stalwart queue depth.

1. **AWS SES Metrics & SNS Alerts:**
   - You already have `revlet-ses-alerts` SNS topic in `ap-south-1`.
   - Ensure SES bounce/complaint notifications are persisted to `organizations/{orgId}/mailMetrics/{YYYY-MM-DD}` (atomic `FieldValue.increment(1)` for `sent`, `bounced`, `complained`, `deferred`).
2. **Stalwart Queue Endpoint:**
   - Query Stalwart's admin API (`/api/queue` or equivalent) from a server action / API route authenticated with `STALWART_ADMIN_TOKEN`.
   - Return: total queued, deferred count, oldest message age.
3. **UI (`revlet`):**
   - Add a **Mail Health** card under Organization → Email Governance showing:
     - 7-day Bounce Rate % (warn > 2%, critical > 5%)
     - Complaint Rate % (warn > 0.08%, critical > 0.1%)
     - Current Stalwart Queue Depth & Deferred count.
4. **Verify:**
   - Trigger a simulated bounce via AWS SES mailbox simulator (`bounce@simulator.amazonses.com`) → confirm counter increments and appears in UI.

---

### 3. Per-Org Quarantine Retention
**Goal:** Allow each organization to configure quarantine retention (default 90 days) instead of a fixed global value.

1. **Schema (`organizations/{orgId}`):**
   - Add optional `mailQuarantineRetentionDays?: 30 | 60 | 90 | 180` (default `90`).
2. **Code (`src/lib/mail-quarantine.ts`):**
   - When writing a new `mailQuarantine` document, read `orgData.mailQuarantineRetentionDays ?? 90` and set:
     `expireAt: Timestamp.fromMillis(Date.now() + days * 86400 * 1000)`
   - **Legal Hold Guard:** If the org has `holdAllMailboxes` or an active legal hold on the custodian, omit `expireAt` so Firestore TTL does not delete held messages.
3. **UI (`revlet`):**
   - Add a dropdown in Email Governance Settings (`30`, `60`, `90`, `180` days) gated by `verifyUserOrgAccess` + `EMAIL_ADMIN_PERMISSION`.
4. **Verify:**
   - Change org setting to `30` days → create test quarantine item → verify `expireAt` is ~30 days out.

---

## Phase 2: Do Next (Deliverability & Domain Posture)

### 4. DMARC Aggregate Reports (RUA) Collection & Weekly Parsing
**Goal:** Collect and visualize DMARC RUA XML reports for customer domains. *(Skip RUF forensic reports — most receivers no longer send them due to privacy.)*

1. **DNS Record (Cloudflare DNS):**
   - When provisioning DMARC for a domain, set `rua=mailto:dmarc-rua@revlet.me` (or per-domain alias).
2. **Inbound RUA Endpoint:**
   - Configure Stalwart to route `dmarc-rua@revlet.me` to a webhook/handler `/api/mail/v1/dmarc-rua` (authenticated with `STALWART_MTA_HOOK_SECRET`).
   - Decompress `.gz` / `.zip` XML attachments, parse `<feedback>` (`policy_published`, `record.row.source_ip`, `count`, `dkim`, `spf`).
   - Store aggregated daily/weekly stats in `organizations/{orgId}/dmarcReports/{YYYY-MM-DD}`.
3. **UI:**
   - Show Pass vs. Fail volume, top sending IPs, and alignment status in the Domain DNS / Email Health tab.
4. **Verify:**
   - POST a sample DMARC RUA XML payload to `/api/mail/v1/dmarc-rua` → confirm parsed stats appear in Firestore.

---

### 5. MTA-STS + TLS-RPT
**Goal:** Enforce strict TLS for inbound mail and receive TLS failure reports.

1. **Policy Hosting:**
   - Serve `https://mta-sts.<domain>/.well-known/mta-sts.txt` (or via a Cloudflare Worker route) with:
     ```text
     version: STSv1
     mode: testing
     mx: mx.revlet.me
     max_age: 86400
     ```
   - Switch `mode: enforce` and `max_age: 604800` once verified.
2. **DNS Records (Cloudflare DNS):**
   - `_mta-sts.<domain>` TXT: `v=STSv1; id=<YYYYMMDDHHMMSS>`
   - `_smtp._tls.<domain>` TXT: `v=TLSRPTv1; rua=mailto:tls-rpt@revlet.me`
3. **TLS-RPT Endpoint:**
   - Route `tls-rpt@revlet.me` → `/api/mail/v1/tls-rpt` to parse JSON reports and log any TLS negotiation failures.
4. **Verify:**
   - `curl https://mta-sts.<domain>/.well-known/mta-sts.txt` returns `200 OK` with `text/plain`.

---

### 6. DKIM Selector / Key Rotation
**Goal:** Support zero-downtime DKIM key rotation instead of a single hardcoded `revlet` selector.

1. **Dual-Selector Support:**
   - Support `revlet1._domainkey.<domain>` and `revlet2._domainkey.<domain>` in Cloudflare DNS.
   - Store `activeDkimSelector` (`revlet1` | `revlet2`) on `organizations/{orgId}`.
2. **Rotation Flow:**
   - Generate new 2048-bit RSA (or Ed25519) keypair → publish new selector TXT record in Cloudflare DNS → wait for DNS propagation → switch `activeDkimSelector` in Stalwart/SES → remove old selector after 7 days.
   - *(Note: If using AWS SES EasyDKIM, AWS manages key rotation automatically.)*

---

## Phase 3: BIMI Support (Brand Indicators for Message Identification)

**Goal:** Let organizations publish and validate BIMI records so their verified logo appears in supporting inboxes (Gmail, Apple Mail, Yahoo).

1. **Prerequisites Check (in Revlet UI):**
   - Before allowing BIMI setup, verify the domain has:
     1. **DMARC** set to `p=quarantine` (pct=100) or `p=reject` (BIMI is ignored with `p=none`).
     2. **SVG Tiny PS** logo hosted over HTTPS (no scripts, square aspect ratio, `<title>` element).
     3. **VMC (Verified Mark Certificate)** `.pem` URL (optional for some providers like Yahoo, **required** for Gmail).
2. **DNS Provisioning (Cloudflare DNS):**
   - Create `default._bimi.<domain>` TXT record:
     - With VMC: `v=BIMI1; l=https://<domain>/bimi-logo.svg; a=https://<domain>/bimi-vmc.pem`
     - Without VMC (self-asserted): `v=BIMI1; l=https://<domain>/bimi-logo.svg;`
3. **UI (`revlet`):**
   - Add a **BIMI** section under Domain Email Authentication with:
     - DMARC enforcement status badge (blocks/warns if `p=none`).
     - Inputs for SVG URL and optional VMC `.pem` URL (validated for `https://`).
     - One-click "Publish BIMI Record" to Cloudflare DNS.
4. **Verify:**
   - `dig TXT default._bimi.<domain>` returns the valid `v=BIMI1; ...` record.

---

## Phase 4: Frontend UI Wiring (`revlet` Dashboard)

The backend endpoints are live, but no frontend `.tsx` components are wired to them yet. Add the UI panels below under **Organization → Email / Governance** (follow `revlet-brand-voice` zero-chroma Sovereign Obsidian / Machined Titanium styling, and pass `Authorization: Bearer <idToken>` from Firebase Auth).

### 1. Mail Health & Queue Dashboard Card
- **Where:** `src/components/services/email-governance-panel.tsx` (or a new `src/components/services/mail-health-card.tsx` mounted in the Email Governance tab).
- **API:** `GET /api/mail/v1/queue-health?orgId=<orgId>`
- **Display:**
  - `healthStatus` badge (`healthy` / `warning` / `critical`)
  - 7-day Bounce Rate % (`bounceRate7d`) and Complaint Rate % (`complaintRate7d`)
  - `stalwartQueue.total`, `stalwartQueue.deferred`, `stalwartQueue.oldestAgeMs`
  - `warnings` and `critical` alert banners.

### 2. Per-Org Quarantine Retention Selector
- **Where:** Email Governance Settings (`src/components/services/email-governance-panel.tsx` or Org Settings).
- **Action:** `updateOrganizationWorkspace(idToken, orgId, { ..., mailQuarantineRetentionDays })`
- **Display:** Dropdown with `30`, `60`, `90` (default), `180` days.

### 3. DMARC RUA & TLS-RPT Summary
- **Where:** Domain DNS / Email Authentication tab.
- **Data:** Read `organizations/{orgId}/dmarcReports` and `tlsRptReports` (or add a lightweight `GET` route / server action).
- **Display:** Weekly pass/fail counts, top sending IPs, and TLS failure summary.

### 4. MTA-STS, DKIM Rotation & BIMI Controls
- **Where:** Domain Email Authentication tab (`src/components/services/`).
- **APIs:**
  - **MTA-STS:** `GET` / `POST /api/mail/v1/mta-sts/config` (show `policyUrl`, DNS records `_mta-sts` & `_smtp._tls`, mode toggle `testing` / `enforce`).
  - **DKIM Rotation:** `GET` / `POST /api/mail/v1/dkim/keys` (`action: 'generate'` to create `revlet1`/`revlet2` staging key + show DNS TXT record; `action: 'activate'` with Step-Up MFA to switch).
  - **BIMI:** `GET` / `POST /api/mail/v1/bimi/config` (inputs for `https://` SVG Tiny PS URL and optional VMC `.pem` URL; show DMARC `p=quarantine`/`p=reject` prerequisite status).

### 5. Verify
- Run `npm run typecheck && npm run lint` in `revlet/` after wiring the components, then test each panel in the browser against `localhost:9002`.

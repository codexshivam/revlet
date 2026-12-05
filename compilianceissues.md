# Revlet — Data Policy & Compliance Remediation Guide

Verified against the local codebase on 2026-12-05 (`revlet/` = app.revlet.me, `revlet-website/` = revlet.me).
Audience: AI agents implementing fixes. **Owner-supplied facts are listed in §7 at the bottom — do not invent them.**

> This is an engineering guide, not legal advice. All legal wording must be reviewed by the owner/counsel.

---

## 0. Rules for AI Agents

### DO
- Implement only §3 items marked **CODE**. Do items in the order of §4.
- Run `npm run typecheck && npm run lint` in the repo you changed after each task; add tests under `revlet/tests/` (run: `NODE_ENV=test npx tsx --test tests/*.test.ts`).
- Reuse existing patterns: `verifyUserOrgAccess`, `assertStepUpMfa`, `logMailAuditEvent`, `enforceRateLimit` (`src/lib/security/rate-limit.ts`), Firestore TTL via `fieldOverrides` in `firestore.indexes.json`, `system/erasureLogs`.
- Where a value belongs to §7 (region, DPO email, retention periods, legal text), read it from an env var / config constant with a clearly named placeholder `TODO_OWNER:` and **stop and list it in your final report**.
- Make every new purge/retention job **dry-run by default** (log what it would delete) until the owner enables it with an env flag.
- Keep website changes inside `revlet-website/` and app changes inside `revlet/`.

### DO NOT
- **Never write legal text as fact you don't know** (e.g. claim SCCs/DPAs are signed, name a hosting region, promise a retention period). Use values from §7 only.
- Never delete or migrate production data, run `firebase deploy`, `wrangler deploy`, or change Amplify env vars without explicit user approval.
- Never print/commit secrets. Never run `rm -rf`, `git push --force`, `git reset --hard`.
- Never purge data under an active **Legal Hold** (`legalHolds`, `holdAllMailboxes`); every retention/erasure path must check holds first.
- Never load analytics/telemetry before consent (see C1). Never pre-tick consent boxes.
- Don't weaken existing controls (step-up MFA on export/erase, rate limits, audit logs).
- Don't add dependencies without asking.

### On error
| Symptom | Action |
|---|---|
| Typecheck/lint fails | Fix only your change; confirm pre-existing with `git stash`, report if unrelated. |
| Firestore TTL not deleting | TTL field must be a `Timestamp` (not number/string) and the index override must be deployed (owner action). |
| Purge would touch held data | Abort that item, log, continue; never override holds. |
| Missing §7 value | Leave `TODO_OWNER` placeholder, continue, list in report. |

---

## 1. Verification Summary (claims vs. code)

Legend: ✅ confirmed · ⚠️ partly true · ❌ wrong / already handled

| ID | Claim | Verdict | Evidence / correction |
|---|---|---|---|
| D1 | No Firestore region control | ⚠️ | Region is fixed at project creation, not code-controllable. Real gap = **undocumented** region (owner fact §7-A). No `FIREBASE_LOCATION` found. Adding an env var does nothing technically; use it only as documentation/config for the privacy page. |
| D2 | SES region hard-defaulted | ✅ | `src/lib/revlet-alerts.ts:29-33` — `REVLET_AWS_REGION || AWS_REGION || 'ap-south-1'`. It *is* env-configurable already; issue is the silent default. |
| D3 | RevenueCat gets email | ⚠️ | Billing keyed by `orgId` (`app_user_id`); no customer email found in `src/lib/revenuecat-client.ts`. Still a processor → must be listed in privacy policy. |
| D4 | Turnstile sends IP | ✅ | `src/lib/turnstile.ts` sets `remoteip`. Optional field; can be dropped. "EU endpoint" does not exist — ignore that suggestion. |
| D5 | Firebase/Google transfers | ✅ (documentation gap only) | |
| E1 | Personal deletion exists | ✅ | `account-privacy.ts` `deletePersonalAccount` |
| E2 | Org mail data not erased | ✅ (by design) | Controller/processor split: org is controller of workspace data. Website privacy §"Controller vs. processor" already says so. Needs admin purge tool (T7). |
| E3 | "No erasure on disable" cites `auth-helper.ts` | ❌ in citation / ⚠️ in substance | `auth-helper.ts` never disables users (the claim's code reference is wrong). Disabling only happens inside erasure (`account-privacy.ts:178`) right before deletion. No separate "disabled-account" state exists → **no action**. |
| E4 | Support tickets not erased | ✅ | `supportTickets` (by `ownerId`) is exported but **not** deleted/anonymized in `deletePersonalAccount` (`account-privacy.ts` ops list L181-230). |
| E5 | No erasure receipt email | ✅ | Receipt only written to `system/erasureLogs/records`; no email sent. |
| P1/P3 | Export exists, needs step-up | ✅ | OK. |
| P2 | Mail content not exported | ✅ | Export covers profile/MFA/workspaces/memberships/tickets only. Mail content lives in Stalwart (JMAP); org is controller, so provide org-admin export rather than self-serve (T9, optional). |
| R1/R2 | No TTL on audit logs etc. | ✅ | `firestore.indexes.json` TTL overrides cover `mailSettingsWriters`, `mailRateLimits`, `revokedMailSessions`, `mailSnoozes`, `mfaChallenges`, `mailQuotaSubmissions`, invites (`expireAt`) — **not** `mailAuditLogs`, `teamAuditLogs`, `billingProcessedEvents`, `mailQuarantine`. Retention periods are an owner decision (§7-C); security audit logs often *should* be kept 1–7 years. |
| R3/M2 | Quarantine kept indefinitely | ✅ | `mailQuarantine` has no expiry. |
| R4 | Ephemeral purge opt-in | ✅ | `REVLET_ENABLE_EPHEMERAL_PURGE !== 'true'` ⇒ dry-run. Intentional safety default; owner must decide to enable (§7-C). |
| R5 | Invite TTL | ✅ OK | `expireAt` TTL exists. |
| L1 | No consent banner | ⚠️ | **Marketing site has one** (`revlet-website/src/components/cookie-consent.tsx`, prefs `essential/preferences/telemetry`, telemetry default off). **The app has none**, yet `src/firebase/telemetry.ts` loads Firebase Analytics + Performance. Need to confirm telemetry respects consent (T1). |
| L2 | No privacy/terms/cookie pages | ❌ | Exist on website: `privacy-page.tsx`, `terms-page.tsx`, `cookies-page.tsx`; app signup links to `revlet.me/terms` and `/privacy` (`signup/page.tsx:445-460`). Gaps inside them: RevenueCat not listed as subprocessor (list has AWS, Cloudflare, Google/Firebase, Stalwart; Vercel was removed); transfer section generic (no region/SCC/DPA specifics); no DPA page; no retention table by category. |
| L3 | No lawful basis recorded | ⚠️ | Signup shows "By continuing, you agree…" text but stores no acceptance record. Lawful basis for account creation is *contract*, not consent — don't add a consent checkbox for it; record **terms acceptance** (version + timestamp). |
| L4 | No age gate | ✅ | No age field. |
| L5 | Marketing emails w/o opt-in | ⚠️ | Emails sent are transactional (welcome/ticket received), which don't need marketing opt-in. No marketing sends found. Only add opt-in if/when marketing email exists. |
| S2 | No DSAR intake | ⚠️ | Privacy page says email `hello@revlet.me`; no in-app tracking. |
| B1/B2 | No breach pipeline | ✅ | Privacy §13 mentions breach notice, but no incident log/process in code. |
| D1(8) | Signup minimization | ❌ | Phone and address are already labelled **Optional** (`signup/page.tsx:522-536`). Only needs purpose text. |
| D2(8) | Encryption at rest | ⚠️ | Google/AWS/Cloudflare encrypt at rest by default; app-level AES-256-GCM for Cloudflare tokens. Documentation only. |
| D3(8) | PII in support emails | ⚠️ | Support emails include ticket subject/description sent to the support inbox (`support.ts`); necessary for support. Low priority: keep, mention in policy. |
| M1 | No default mail retention | ✅ | Standard mailboxes unlimited; owner policy (§7-C). |
| M3 | No rectification for mail | ⚠️ | Mail rectification = user edits/deletes own mail; org admin controls. Document only. |

**Not valid, do not implement:** E3 (no code change), D4 "EU endpoint", L5 marketing opt-in (until marketing emails exist), signup "make phone/address optional" (already), new `/privacy` and `/terms` pages in the app (they live on revlet.me — link, don't duplicate).

---

## 2. Priority

1. Legal/consent correctness: T1 (app telemetry consent), T2 (terms/age acceptance record), T3 (website policy updates).
2. Data-subject rights: T4 (support ticket erasure), T5 (erasure receipt), T6 (DSAR intake).
3. Retention: T7 (admin mailbox purge), T8 (TTL + purge jobs).
4. Breach readiness: T10. Documentation/config: T11.

---

## 3. Tasks (CODE)

### T1 — Consent gate for app telemetry (revlet)
- **Files:** `src/firebase/telemetry.ts` (Analytics L14, Performance L23/L158); new `src/components/privacy/consent-banner.tsx`; mount in `src/app/layout.tsx`.
- **Do:** Read the same preference key the website uses (`revlet_cookie_preferences_v1`, `telemetry` boolean) — note localStorage is **per-origin**, so app.revlet.me needs its own banner/storage with the same schema. Initialize Analytics/Performance **only** when `telemetry === true`; default off; expose "Cookie settings" link in footer/account settings; on withdrawal call `setAnalyticsCollectionEnabled(false)`. Banner: Accept / Reject / Customize, equal prominence, no pre-ticked boxes. Store `{telemetry, updatedAt, policyVersion}`.
- **Don't:** block essential auth/session storage; don't load GTM/GA scripts before consent. Consent banner must work with the nonce CSP in `src/middleware.ts` (no inline scripts).
- **Verify:** fresh profile → no `firebase/analytics` network calls (`google-analytics.com`, `firebaselogging`) until Accept; Reject persists across reloads; test via a unit test of the preference reader.

### T2 — Record terms acceptance + age confirmation (revlet)
- **Files:** `src/app/signup/page.tsx` (~L436-462), `src/app/actions/organization.ts` (user/org creation).
- **Do:** Replace the passive sentence with an unticked required checkbox: "I am at least **{MIN_AGE}** years old and agree to the Terms and Privacy Policy" (links stay to revlet.me). `MIN_AGE` and policy `TERMS_VERSION`/`PRIVACY_VERSION` come from a constants file (`src/lib/compliance.ts`) — see §7-D. Server side: reject signup when not accepted; persist on the user doc `legal: { termsVersion, privacyVersion, acceptedAt, minAgeConfirmed: true }` (server-side `FieldValue.serverTimestamp()`; clients cannot write it — rules already restrict user docs, verify).
- **Don't:** add a *consent* basis label for account creation (it's contract); don't collect date of birth (data minimization).
- **Verify:** unchecked → submit disabled and server rejects; checked → user doc contains `legal`.

### T3 — Complete the public policy pages (revlet-website)
- **Files:** `src/components/privacy-page.tsx`, `cookies-page.tsx`, `terms-page.tsx`, `SiteFooter.astro`; optional new `src/pages/dpa.astro` + `dpa-page.tsx`, `subprocessors` section.
- **Do (with §7 facts only):**
  - Add **RevenueCat** (billing, keyed by org ID) and **Cloudflare Turnstile** to the subprocessor tables (Vercel already removed; the AWS entry now covers Amplify hosting), with purpose + region from §7-A/B.
  - Rewrite §10 *International transfers* to name the actual regions and the mechanism actually in place (§7-B). If a mechanism isn't confirmed, write it neutrally; do not claim SCCs.
  - Add a **retention table** by data category using §7-C values, plus statement of Legal Hold exception.
  - Add **how to exercise rights** (contact from §7-E, response time 30 days, appeal/complaint to supervisory authority), CCPA "Do not sell/share: we do not sell or share personal information" **only if the owner confirms** (§7-E).
  - Add breach notice summary (72h to authorities where required) and DPA availability.
  - Cookie page: list actual storage keys/cookies and what telemetry uses (verify against app code).
- **Don't:** copy legal text from other companies verbatim; don't state certifications.
- **Verify:** `npm run build` of the website succeeds; footer links resolve.

### T4 — Anonymize support tickets on erasure (revlet)
- **File:** `src/app/actions/account-privacy.ts` `deletePersonalAccount` (ops batch L181-230); `src/app/actions/support.ts`.
- **Do:** Query `supportTickets where ownerId == uid`; in the same batched ops, **anonymize** (not delete, unless owner chooses §7-C): set `ownerId: 'erased'`, blank/redact `email`, `name`, `description`, `attachments`; keep ticket id, status, timestamps. Record count in the erasure receipt. Respect batch limits (500 ops → chunk).
- **Verify:** unit test with Firestore mock/emulator: after erasure no ticket contains the user's email/uid; receipt contains count only.

### T5 — Erasure confirmation email (revlet)
- **File:** `account-privacy.ts` (after receipt write L218-226).
- **Do:** Capture the email **before** deleting the Auth user; after success call `sendRevletAlertEmail` with a minimal, non-sensitive confirmation (no UID, no data); failure must not fail the erasure (log only). Don't store the email in the receipt.
- **Verify:** test that receipt has no email and mail call is made with captured address.

### T6 — DSAR intake & tracking (revlet)
- **Files:** new `src/app/actions/privacy-requests.ts`, `src/app/api/privacy/dsar/route.ts` (public form for non-logged-in requesters), Firestore collection `privacyRequests`, admin view under `/management` (reuse existing super-admin pattern).
- **Do:** Record `{type: access|erasure|portability|rectification|objection, requesterEmail(hash + encrypted or minimal), status, createdAt, dueAt = createdAt+30d, resolvedAt}`; Turnstile + `enforceRateLimit` (public: 5/hour/IP hash); auto-acknowledge email; identity verification step (email link) before action; logged-in users can file from account settings and link to existing export/delete actions. Status changes → audit log.
- **Don't:** act on a request before verifying identity; don't expose request contents publicly; don't store raw IPs.
- **Verify:** tests for validation, rate limit, dueAt calc, status transitions.

### T7 — Org-admin mailbox purge on member removal (revlet)
- **Files:** `src/app/actions/email-governance.ts` / mail user deletion path (`purgeExpiredMailData` in `src/lib/mail-internal.ts` already purges after the 14-day recovery window).
- **Do:** Confirm purge covers Stalwart mailbox + `mailQuarantine` entries for that user + aliases; add quarantine cleanup for purged users; keep **Legal Hold** skip (verify existing check). Surface a "Purge now (skip recovery window)" action requiring step-up MFA + `GOVERNANCE`/admin permission + audit event, blocked when a hold applies.
- **Verify:** test hold ⇒ refusal; non-hold ⇒ purge + audit record.

### T8 — Retention TTLs and purge jobs (revlet)
- **Files:** `firestore.indexes.json` (`fieldOverrides`), writers in `src/lib/mail-internal.ts` (`logMailAuditEvent` ~L42-67), team audit writer in `team.ts`, `src/lib/mail-quarantine.ts`, webhook `billingProcessedEvents`, `src/app/api/cron/schedule-run/route.ts`.
- **Do:** Add `expireAt: Timestamp` on new docs using constants from `src/lib/compliance.ts` (`RETENTION_DAYS = { mailAuditLogs, teamAuditLogs, billingProcessedEvents, mailQuarantine }` — values from §7-C; if unset use **no expiry** and warn). Add TTL overrides to `firestore.indexes.json` (owner deploys). Quarantine: skip expiry for docs with an active legal hold. Backfill script `scripts/backfill-retention.mjs`: **dry-run default**, `--apply` flag, never prints content.
- **Don't:** apply TTL to security audit logs below the owner's chosen period; don't delete billing records required for tax (owner decision).
- **Verify:** unit test that new docs get `expireAt` as `Timestamp` with correct offset; held quarantine items have none.

### T9 — Mailbox export for org admins (optional, revlet)
JMAP export of a member's mailbox as `.mbox`/JSON, step-up MFA + admin permission + audit event, rate-limited, size-capped, delivered via short-lived signed URL (R2). Only after T6.

### T10 — Breach readiness (revlet)
- **Do:** New `securityIncidents` Firestore collection (super-admin only): `{detectedAt, discoveredAt, category[], dataTypes[], affectedCount, status, notifiedAuthorityAt, notifiedSubjectsAt}`; add `docs/BREACH_RESPONSE.md` runbook skeleton (72-hour clock, roles from §7-F, templates). Detection signals (cheap, existing data): spikes in MFA lockouts (`mfaLockedUntil`), rate-limit denials (`system/rateLimits`), bulk exports → write an incident *draft* and alert the owner email.
- **Don't:** auto-notify authorities/users — human decision only.

### T11 — Documentation & config (revlet)
- Create `docs/DATA_MAP.md` (data categories → collection → processor → region → retention) filled from §7; add `.env.example` entries `REVLET_AWS_REGION` (remove silent `'ap-south-1'` default in `revlet-alerts.ts`: warn in dev, throw in production; Amplify already has REVLET_AWS_REGION=ap-south-1, so this is safe) and optional `FIREBASE_LOCATION` (documentation only).
- Turnstile: keep sending `remoteip` (owner decision §G); just disclose it in the privacy policy.

---

## 4. Implementation Order & Done Criteria

`T2 → T1 → T4 → T5 → T3 → T6 → T8 → T7 → T10 → T11 → (T9)`

Done when: typecheck/lint clean in each changed repo; new tests pass; each task's **Verify** met; final report lists (a) files changed, (b) every `TODO_OWNER` placeholder, (c) owner deploy actions (Firestore index deploy, env flags).

---

## 5. Owner Deploy Actions (not for agents)
- Hosting is AWS Amplify: a push to `main` triggers a deploy — never push without owner approval.
- Deploy updated `firestore.indexes.json` (TTL) and rules if changed.
- Enable purge flags only after reviewing dry-run output: `REVLET_ENABLE_EPHEMERAL_PURGE=true`.
- Sign/obtain DPAs (§7-B), then update the website.

---

## 6. Test Matrix
| Check | How |
|---|---|
| No telemetry before consent | Clean browser; network tab shows no analytics hits until Accept |
| Terms acceptance stored | Signup → `users/{uid}.legal` present with versions |
| Underage/unchecked blocked | Submit without box → server error |
| Ticket anonymization | Erase test user → tickets contain no email/uid |
| Erasure email | Mock mailer receives captured address; none stored |
| DSAR flow | Submit → ack email → status → `dueAt` = +30d |
| Retention | New audit log docs have `expireAt` Timestamp; held quarantine has none |
| Hold safety | Purge on held org/user refuses |

---

# 7. FACTS, DECISIONS & OWNER INPUT

Legend: ✅ verified from AWS/GCP CLI on 2026-12-05 · 🟦 recommended default (agents may use it; owner can override) · ⬜ **owner must fill** (agents: leave `TODO_OWNER`).

> Vercel is no longer used. `vercel.json`, `.vercel/`, `VERCEL_ENV` checks and Vercel mentions were removed from `revlet`, `revletmail`, docs and the privacy page. Hosting is **AWS Amplify (`ap-south-1`)**. Do not list Vercel as a subprocessor.

## A. Data locations
| Item | Value | Status |
|---|---|---|
| Firestore (`revlet` project, `(default)` DB) | `asia-south1` (Mumbai, India), Firestore Native | ✅ `gcloud firestore databases list` |
| Firebase Auth / Analytics / Performance | Google-managed; user-data location is **not selectable** — describe as "Google global infrastructure", not "India" | 🟦 |
| AWS SES / SNS | `ap-south-1` (Mumbai). Verified domains incl. `revlet.me`; SNS topic `revlet-ses-alerts` in `ap-south-1`; Amplify env `REVLET_AWS_REGION=ap-south-1` | ✅ |
| App hosting (app.revlet.me) | AWS Amplify Hosting, app `d19398vmyynn62`, region `ap-south-1`, branch `main` | ✅ |
| Stalwart mail server (`mx.revlet.me`) | AWS Mumbai (IP `13.126.43.133`, AS16509, Maharashtra) → treat as `ap-south-1` | ✅ by IP geolocation (confirm instance is EC2 in `ap-south-1`) |
| Cloudflare R2 buckets | `revlet-mail-blobs`, `revlet-mail-backups`, `revlet-mail-upload-tickets`: **APAC** (jurisdiction `default`). `revlet-it-manager-opennext-cache` (build cache, no personal data): **WEUR**. | ✅ Cloudflare API |
| Marketing site (revlet.me) | Cloudflare Workers Static Assets (global edge) | ✅ (`wrangler.jsonc`) |
| Customer geography | **Worldwide** (owner). Therefore write policy for global customers: GDPR + UK GDPR + CCPA/CPRA + India DPDP, and include transfer language (data stored in India/APAC) for all non-Indian customers. | ✅ decided |

**Consequence for policy text (T3):** primary storage (Firestore, SES, hosting, mail server) is in **India (Mumbai)**. EU/UK customers' data therefore transfers to India, and Firebase Auth/RevenueCat/Cloudflare involve US/global processing. Write the transfer section accordingly and name SCCs only after §B is confirmed.

## B. Processor agreements
| Processor | Data | Standard mechanism (publicly documented) | Signed/accepted? |
|---|---|---|---|
| Google Cloud / Firebase | Auth, Firestore, analytics | Google Cloud DPA / Firebase data processing terms incl. SCCs apply via the Cloud/Firebase terms | 🟦 expected automatically — ⬜ confirm in Google Cloud console → *Privacy / Data processing* |
| AWS (Amplify, SES, SNS, Stalwart host) | hosting, email content | AWS GDPR DPA is part of AWS Service Terms | 🟦 automatic — ⬜ confirm in AWS Artifact |
| Cloudflare | DNS, edge, R2, Turnstile | Customer DPA incorporated into Cloudflare terms | 🟦 automatic — ⬜ confirm |
| RevenueCat | org ID, entitlements | DPA available from RevenueCat | ⬜ must request/sign |
| Customer-facing Revlet DPA | | Owner/counsel | ⬜ (agent may draft a template **for counsel review**) |

## C. Retention (🟦 recommended defaults; used by T8)
| Category | Recommended | Rationale |
|---|---|---|
| `mailAuditLogs` | **365 days** | security evidence; shorter risks incident investigation |
| `teamAuditLogs` | **365 days** | same |
| `billingProcessedEvents` | **180 days** | idempotency only; stale-event guard covers ordering |
| `mailQuarantine` | **90 days**, no expiry while a Legal Hold applies | data minimisation |
| Support tickets on erasure | **anonymize** (keep non-personal metadata) | T4 |
| Mailbox deletion recovery window | **14 days** (unchanged; matches published policy) | |
| Standard mailboxes | unlimited, **org-controlled** (org is controller) | |
| Ephemeral 21-day mail purge | **keep dry-run → enable after reviewing one dry-run report**, then set `REVLET_ENABLE_EPHEMERAL_PURGE=true` | |
| Invoices / billing records | Owner currently retains **forever**. Recommended: keep **8 years** after the financial year (typical Indian tax/company-law horizon), then delete or anonymize; keep only what an invoice needs (no extra personal data). If owner insists on indefinite, disclose "retained as required by tax/accounting law" and revisit with accountant. | 🟦 |

## D. Legal / product decisions
| Item | Value | Status |
|---|---|---|
| Minimum signup age | **18** (B2B IT admin tool; also avoids India DPDP "child" parental-consent rules and GDPR Art. 8 issues) | 🟦 |
| `TERMS_VERSION` / `PRIVACY_VERSION` | `2026-12-05` (update on every policy change) | 🟦 |
| Jurisdictions to name | GDPR, UK GDPR, CCPA/CPRA, India DPDP Act 2023 (add LGPD/PIPEDA only if you have customers there) | 🟦 |
| Selling/sharing personal data; marketing email | Owner confirmed: **no selling**. State "we do not sell or share personal information"; no marketing sends in code (transactional only) | ✅ owner |
| Legal entity / data controller | **Shivam Yadav** (individual / sole proprietor operating Revlet) | ✅ owner |
| Correspondence address (use exactly this format in policies) | Shivam Yadav, 236-A Guru Fateh Town, Kharar, Mohali – 140301, Punjab, India | ✅ owner |

## E. Contacts
| Item | Value | Status |
|---|---|---|
| Privacy / DSAR / grievance contact | **Shivam Yadav — revlet@shivm.co** (use this in policies instead of or alongside `hello@revlet.me`) | ✅ owner |
| DSAR response time | 30 days (extendable per law) | 🟦 |
| DPO / EU-UK representative | Likely not required for a small B2B processor; confirm with counsel | ⬜ |
| India grievance officer | Shivam Yadav, revlet@shivm.co, address above | ✅ owner |
| DSAR handler | Shivam Yadav | ✅ owner |

## F. Breach response
| Item | Value | Status |
|---|---|---|
| Notification clock | 72h to authority (GDPR); CERT-In requires reporting of cyber incidents within **6 hours** (India) | 🟦 put both in runbook |
| Incident owner | Shivam Yadav, revlet@shivm.co (no backup; add one when possible) · phone ⬜ | ✅ / ⬜ phone |
| Customer notification template | agent drafts, owner approves | 🟦 |

## G. Approvals
| Item | Decision | Status |
|---|---|---|
| Firestore TTL index overrides (deployed by owner) | yes, after dry-run backfill | 🟦 |
| Stop sending IP to Turnstile | **No — keep** (bot defence, legitimate interest; disclose in policy) | 🟦 |
| Make `REVLET_AWS_REGION` mandatory in production | **Yes — safe**, already `ap-south-1` in Amplify | ✅ |
| Counsel review before publishing policies | recommended | ⬜ |

## H. Still needed from you (short list)
1. Confirm DPA status in Google Cloud / AWS Artifact / Cloudflare dashboards and sign the RevenueCat DPA (how-to given in chat).
2. A phone number for breach contact (optional, runbook only).
3. Decide invoice retention (8 years recommended vs. forever).
4. Counsel review of final policy wording.

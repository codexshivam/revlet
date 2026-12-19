# Revlet (`app.revlet.me`) — Repository Rules

## Stack & Layout
- **Framework**: Node 24, Next.js 15.5 (`--turbopack`), React 19, TypeScript 5, Tailwind CSS 3, Radix UI, Zod 4.
- **Backend / Data**: Firebase Client SDK 13 (`src/firebase/`), Firebase Admin SDK 13, Firestore (`firestore.rules`, `firestore.indexes.json`), Firebase Storage (`storage.rules`). Default Firebase project: `revlet` (`.firebaserc`).
- **Hosting**: AWS Amplify (`amplify.yml`, app `d19398vmyynn62`, `ap-south-1`).
- **Key Paths**: `src/app/` (routes, Server Actions in `src/app/actions/`, API routes in `src/app/api/`), `src/components/`, `src/firebase/`, `src/hooks/`, `src/lib/`, `src/middleware.ts`, `infrastructure/`.

## Verification Commands
Run these from `revlet/`:
- Dev server: `npm run dev` (runs on port `9002`)
- Typecheck: `npm run typecheck` (`tsc --noEmit`)
- Lint: `npm run lint` (`next lint`)
- Tests: `node --import tsx --test tests/*.test.ts`
- Build: `npm run build` (`NODE_ENV=production next build`)
- Security check: `npm run security:check` (`npm audit --audit-level=critical && tsc --noEmit && next lint`)
- Secret scan: `bash "../.agents/skills/revlet-security-audit/scripts/quick-audit.sh" .` (scoped `gitleaks --config .gitleaks.toml`, static danger checks, `npm audit`, typecheck, lint; only `src/firebase/config.ts` is allowlisted in `.gitleaks.toml`)

## Security & Architecture Invariants
- **Server Actions (`"use server"`)**:
  - Never export internal helper functions from `"use server"` modules; move non-action helpers into a server-only module (`import 'server-only'`).
  - Every org-scoped Server Action must call `verifyUserOrgAccess` with explicit `requiredPermissions` and strict tenant and resource matching (fail closed when IDs are missing or mismatched).
- **Firestore & Storage Rules**:
  - `/organizations/{orgId}` is `allow create, update, delete: if false;` (Admin SDK only); reads are strictly UID-bound (`ownerId`, `memberIds` with `email_verified == true`, or `admin == true`).
  - All server-only subcollections (`secrets`, `privateSecrets`, `snsProcessedEvents`, `mail*`, `migrationBatches`, `migrationArchives`, `billingPrivate`, `billingProcessedEvents`, `dnsAuditLogs`, `teamAuditLogs`, `mcpTokens`, `mailSnoozes`, `system`, `system_zone_bindings`, `mailDomainBindings`, `privateMfa`, `mfaPasskeys`, `mfaChallenges`) must remain `allow read, write: if false;`.
  - Never allow client-side updates to `ownerId`, `domain`, `mailServiceActive`, or quota fields.
  - Never hardcode personal emails as SuperAdmin bypasses in `storage.rules` or `firestore.rules`; rely on custom claims (`request.auth.token.admin == true`).
- **Cryptography, Billing, Migrations & Webhooks**:
  - Never fall back to hardcoded encryption keys or salts; fail fatally if required secret env vars are unset. Use constant-time comparison (`crypto.timingSafeEqual`) for internal secrets and HMAC signatures.
  - Webhook and cron endpoints (`/api/mail/v1/sns-bounce`, `/api/mail/v1/mta-hook`, `/api/mail/v1/rspamd-webhook`, `/api/billing/revenuecat/webhook`, `/api/cron/schedule-run`) must verify auth/signatures, enforce `TopicArn` allowlists where applicable, and deduplicate event IDs in Firestore.
  - Migration routes (`/api/migrations/archive-upload`, `/api/migrations/worker-callback`) must reject `.pst`, enforce the `50 MiB` cap, and verify HMAC callback signatures + org bindings.
  - Billing `/api/billing/revenuecat/sync` derives plans/caps strictly from verified server state (INR copy is India-only; USD applies globally including Nepal).
  - Mail domains use `/services/email/domains` (the standalone DNS zone manager was retired).
- **Secrets**: Never open or log `.env.local` or `../firebase-adminsdk.json`. Use `.env.example` for schema reference.

## Workspace references

Read `../AGENTS.md` when working inside Revlet Platform. Consult `../.agents/skills/revlet-security-audit/SKILL.md` (Edition 3.0) for security reviews and `../.agents/skills/revlet-brand-voice/SKILL.md` + `../branding-guidelines.pdf` (Edition 3.0, December 2026) for brand voice, `Plus Jakarta Sans` typography, WCAG 2.2 AA contrast, and closed-source entity facts (no project GitHub links). For policy work, check `../docs/` and keep the copies in `../revlet-website/content/legal/` synchronized, including dates and versions. Verify compliance claims against current controls.

## RevletMail (`mail.revlet.me`) Integration & Architecture
- **Control Plane (`app.revlet.me` ↔ `mail.revlet.me`)**:
  - `revletmail` delegates authentication, live session/revocation checks (`/api/mail/v1/session`, `/api/mail/v1/security-state`), directory/alias lookup, MFA/step-up, user settings, snooze queue, and password changes to `revlet` (`REVLET_CONTROL_PLANE_URL`) authenticated with `REVLET_MAIL_INTERNAL_SECRET` and `TOKEN_ENCRYPTION_SECRET`.
  - `revletmail` caches active `requireLiveMailSession()` checks for 30s in-memory (`src/lib/live-mail-session.ts`) and immediately evicts/rejects revoked sessions.
- **Mail Server & Security**:
  - `revletmail` connects to Stalwart JMAP (`STALWART_BASE_URL`, `mx.revlet.me`) for mail, threads, attachments, and inbound `Authentication-Results` / TLS inspection (`STALWART_TRUST_AUTH_RESULTS`, `STALWART_AUTH_RESULTS_ID`).
  - Immutable JMAP `blobId` attachments use `Cache-Control: private, max-age=86400, immutable`.
- **Client Architecture & Offline Mode**:
  - Real-time updates use a single leader-tab SSE stream (`/api/mail/events`, 20s JMAP poll, 60s security check) that pauses when `document.hidden` or offline.
  - `public/sw.js` serves a branded `/offline.html` fallback on failed offline navigations without caching `/api/*` or authenticated HTML.
  - Core webmail UI is modularized across `webmail-client.tsx`, `mail-sidebar.tsx`, `webmail-dialogs.tsx`, and `src/lib/email-export.ts`, with heavy modals lazy-loaded on demand.

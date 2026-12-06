# Revlet (`app.revlet.me`) — Repository Rules

## Stack & Layout
- **Framework**: Next.js 15.5 (`--turbopack`), React 19, TypeScript 5, Tailwind CSS 3, Radix UI, Zod 4.
- **Backend / Data**: Firebase Client SDK 11 (`src/firebase/`), Firebase Admin SDK 13, Firestore (`firestore.rules`, `firestore.indexes.json`), Firebase Storage (`storage.rules`). Default Firebase project: `revlet` (`.firebaserc`).
- **Hosting**: AWS Amplify (`amplify.yml`, app `d19398vmyynn62`, `ap-south-1`).
- **Key Paths**: `src/app/` (routes, Server Actions in `src/app/actions/`, API routes in `src/app/api/`), `src/components/`, `src/firebase/`, `src/hooks/`, `src/lib/`, `src/middleware.ts`, `infrastructure/`.

## Verification Commands
Run these from `revlet/`:
- Dev server: `npm run dev` (runs on port `9002`)
- Typecheck: `npm run typecheck` (`tsc --noEmit`)
- Lint: `npm run lint` (`next lint`)
- Build: `npm run build` (`NODE_ENV=production next build`)
- Security check: `npm run security:check` (`npm audit --audit-level=critical && tsc --noEmit && next lint`)
- Secret scan: `gitleaks detect --source . --config .gitleaks.toml --no-git` (only `src/firebase/config.ts` is allowlisted in `.gitleaks.toml`)

## Security & Architecture Invariants
- **Server Actions (`"use server"`)**:
  - Never export internal helper functions from `"use server"` modules; move non-action helpers into a server-only module (`import 'server-only'`).
  - Every org-scoped Server Action must call `verifyUserOrgAccess` with explicit `requiredPermissions` and strict `cloudflareZoneId` / tenant matching (fail closed when IDs are missing).
- **Firestore & Storage Rules**:
  - Sensitive subcollections under `/organizations/{orgId}` (`secrets`, `privateSecrets`, `dns_snapshots`, `snsProcessedEvents`, and all `mail*` subcollections) must remain `allow read, write: if false;` (Admin SDK only).
  - Never allow client-side updates to `ownerId`, `domain`, `mailServiceActive`, or quota fields.
  - Never hardcode personal emails as SuperAdmin bypasses in `storage.rules` or `firestore.rules`; rely on custom claims (`request.auth.token.admin == true`).
- **Cryptography & Webhooks**:
  - Never fall back to hardcoded encryption keys or salts; fail fatally if required secret env vars are unset.
  - Webhook endpoints (e.g., `/api/mail/v1/sns-bounce`) must validate `TopicArn` allowlists and deduplicate `MessageId`.
- **Secrets**: Never open or log `.env.local` or `../firebase-adminsdk.json`. Use `.env.example` for schema reference.

## Agent Instruction Files
When working on specific domains, read the corresponding instruction file in `../workers/`:
- **Legal/Compliance work**: Read `../workers/legal.txt` — mandatory version sync, prohibited claims, document sync checklist
- **Security work**: Read `../workers/security.txt` — mandatory security invariants, prohibited patterns, review checklist
- Both files are mandatory reading before any work in their respective domains.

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

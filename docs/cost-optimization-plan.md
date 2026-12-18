# Revlet Platform — Cost Optimization & Performance Plan (Full Install)

**Architecture:** Next.js 15 on AWS Amplify (`ap-south-1`), Firebase/Firestore (`asia-south1`), AWS SES (`ap-south-1`), Stalwart (`mx.revlet.me`), Cloudflare DNS & R2.  
**Strategy:** Keep AWS SES for outbound deliverability; add Upstash HTTP Redis (`@upstash/redis`) for read caching and fast rate limiting; offload heavy async work to Inngest; eliminate N+1 Firestore queries.

---

## 0. Prerequisites (Owner Setup Before Deploy)

1. **Upstash Redis:**
   - Create a regional Redis database in Upstash (`ap-south-1` / Mumbai to match Amplify & Firestore).
   - Add to AWS Amplify (`d19398vmyynn62`, `ap-south-1`) environment variables:
     - `UPSTASH_REDIS_REST_URL`
     - `UPSTASH_REDIS_REST_TOKEN`
2. **Inngest:**
   - Create an Inngest project and connect `https://app.revlet.me/api/inngest`.
   - Add to AWS Amplify environment variables:
     - `INNGEST_EVENT_KEY`
     - `INNGEST_SIGNING_KEY`
3. **Install Dependencies (`revlet/`):**
   ```bash
   npm install @upstash/redis inngest
   ```

---

## 1. Upstash HTTP Redis Cache Layer (`src/lib/cache/upstash.ts`)

- **Why HTTP:** Serverless functions on Amplify do not pool persistent TCP connections. `@upstash/redis` uses REST/HTTP and scales to zero.
- **Rules:**
  - **NEVER cache auth decisions** (`verifyIdToken`, `disabled`, `Suspended`, `permissions`).
  - **Auto-serialization:** `@upstash/redis` serializes/deserializes JSON automatically — do **not** double-encode with `JSON.stringify`.
  - **Graceful fallback:** If `UPSTASH_REDIS_REST_URL` is unset (e.g. local dev/tests), `getCached` calls `fetcher()` directly.
- **TTLs (`CACHE_TTL`):**
  - `orgConfig`: `60`s (non-auth org metadata)
  - `dnsRecords`: `300`s (public DNS lookups)
  - `dmarcStats`: `3600`s
  - `stalwartQueue`: `30`s
- **Invalidate on write:** Call `cache.del(key)` in `updateOrganizationWorkspace` and DNS mutation actions.

---

## 2. Upstash-Backed Rate Limiting (`src/lib/security/rate-limit.ts`)

- Update `enforceRateLimit({ key, limit, windowSec, bucket })` to use Upstash `INCR` + `EXPIRE` when `UPSTASH_REDIS_REST_URL` is set, falling back to the existing Firestore transaction when unset.
- **Important:** Redis `TTL` returns **seconds** (do **not** divide by `1000`).
- **Rollout:** Already wired on `/api/auth/mfa`, `inviteTeamMember`, `resendTeamInvitation`, DNS/governance actions, and `/api/mail/v1/rspamd-webhook`. Add to any remaining mutating `/api/mail/v1/*` routes.

---

## 3. N+1 Firestore Query Optimization

- Audit `src/app/actions/` for loops calling `.get()` on individual documents and replace with `adminDb.getAll(...refs)` (chunks of 100).
- Example targets: bulk member lookups in `team.ts`, multi-org lookups in `account-privacy.ts`.

---

## 4. Background Jobs via Inngest (`src/lib/inngest/`)

- **Client:** `src/lib/inngest/client.ts` (`new Inngest({ id: 'revlet' })`).
- **Serve Route:** `src/app/api/inngest/route.ts` (`serve({ client: inngest, functions: [...] })`).
- **Jobs to offload from request path:**
  1. `mail/ephemeral-purge` — scheduled/triggered ephemeral mail cleanup.
  2. `mail/welcome-email` — non-blocking welcome/erasure confirmation emails with automatic retries.
  3. `dns/propagation-check` — async DNS verification polling.

---

## 5. Observability & Health Check

- **Health Endpoint (`src/app/api/health/route.ts`):**
  - `GET /api/health` → checks Firestore ping + Upstash `PING` (if configured), returns `{ ok: true, services: { firestore, upstash } }`.
- **Structured Logs:** Reuse `logStructured` JSON format (`traceId`, `durationMs`, `service`).

---

## 6. Verification Checklist

1. `npm run typecheck && npm run lint` pass with **0 errors**.
2. `NODE_ENV=test npx tsx --test tests/*.test.ts` passes (including unit tests for `getCached` fallback and `enforceRateLimit`).
3. `GET /api/health` returns `200` locally and on `https://app.revlet.me/api/health`.
4. Rate-limit test: 11 rapid requests to a 10/min endpoint return `429` with `Retry-After` (in seconds).
5. Inngest dashboard shows `/api/inngest` synced with registered functions.

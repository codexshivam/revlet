# Runtime secret rotation

Revlet recognizes `MFA_SIGNING_SECRET_ARN`, `REVLET_MAIL_INTERNAL_SECRET_ARN`, `CRON_SECRET_ARN`, and `TOKEN_ENCRYPTION_SECRET_ARN` in production. Each expects a full Secrets Manager ARN in Mumbai. Configured secrets have a ten-minute per-process cache for AWSCURRENT and AWSPREVIOUS. Unconfigured references use existing environment values so the code can ship before migration.

## AWS and consumer rollout

1. In a staging account or environment, create the four Secrets Manager entries using the existing staging values to avoid changing credentials on first use. Supply only the ARNs to the runtime. Never store secret values in Git, templates, command arguments, or logs.
2. Deploy [rotation.yaml](../infrastructure/secret-rotation/rotation.yaml) with rotation disabled to grant the exact Amplify compute role read access to the target secret. Use an independent stack per signing, cron, or internal-service secret. If using a customer KMS key, grant the relevant execution role access to that key.
3. Deploy and test both Revlet and RevletMail plus every scheduled caller before rotating shared secrets. Each caller must be able to read the new current value without a redeploy or receive it through a coordinated configuration update. For two-way credentials, all receivers must accept the candidate value before either producer starts using it. Keep the previous value until all caches have refreshed and previous sessions have expired.
4. Run one staged rotation and check old and new MFA sessions, both directions of mail API calls, and scheduled dispatch during the overlap. Enable a 90-day schedule for a shared secret only after this exercise passes. The template checks the pending value and AWS stage state. It does not validate the health of external consumers.

## Encryption rotation

The encryption key uses a separate promotion and migration. Existing `keyVersion` identifies the cryptographic format, while `keyId` identifies the AWS secret generation. Keep AWSPREVIOUS throughout the migration and prevent another rotation until every supported envelope is verified.

Run `node --import tsx scripts/reencrypt-runtime-secrets.ts --expected-version=<current-version-id>` with production-mode settings against the intended Firestore project. The default run verifies decryption and prints counters. Repeat with `--apply` to migrate in transactions. Run the dry run again after all writers have refreshed and confirm zero changes and zero failures. Preserve independently recoverable backups before retiring the previous version.

## External credentials

Review Firebase service-account credentials, Cloudflare DNS credentials, and SES SMTP credentials every 180 days. Issue a replacement, deploy it to consumers, verify the affected flow, then revoke the old credential. On suspected exposure, start incident response and rotate immediately.

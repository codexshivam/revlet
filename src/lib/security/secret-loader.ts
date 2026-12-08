import { GetSecretValueCommand, ResourceNotFoundException, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

export type RuntimeSecretName = 'MFA_SIGNING_SECRET' | 'REVLET_MAIL_INTERNAL_SECRET' | 'CRON_SECRET' | 'TOKEN_ENCRYPTION_SECRET';

type SecretPair = { current?: string; previous?: string; versionId?: string };
type CacheEntry = { value?: SecretPair; expiresAt?: number; pending?: Promise<SecretPair> };
const cache = new Map<string, CacheEntry>();
const TTL_MS = 10 * 60_000;
let client: SecretsManagerClient | undefined;

function reference(name: RuntimeSecretName): string | undefined {
  if (process.env.NODE_ENV !== 'production') return undefined;
  return process.env[`${name}_ARN`]?.trim() || undefined;
}

export function readRuntimeSecret(name: RuntimeSecretName): SecretPair {
  const arn = reference(name);
  if (!arn) {
    return { current: process.env[name]?.trim(), previous: process.env[`${name}_PREVIOUS`]?.trim() };
  }
  const entry = cache.get(arn);
  if (!entry?.value || (entry.expiresAt ?? 0) <= Date.now()) {
    throw new Error(`Runtime secret ${name} has not been loaded.`);
  }
  return entry.value;
}

export async function loadRuntimeSecret(name: RuntimeSecretName): Promise<SecretPair> {
  const arn = reference(name);
  if (!arn) return readRuntimeSecret(name);
  if (!/^arn:aws:secretsmanager:ap-south-1:\d{12}:secret:[A-Za-z0-9/_+=.@-]+$/.test(arn)) {
    throw new Error(`Invalid AWS Secrets Manager ARN configured for ${name}.`);
  }
  const existing = cache.get(arn);
  if (existing?.value && (existing.expiresAt ?? 0) > Date.now()) return existing.value;
  if (existing?.pending) return existing.pending;
  client ??= new SecretsManagerClient({ region: 'ap-south-1', maxAttempts: 2 });
  const aws = client;
  const entry: CacheEntry = {};
  entry.pending = (async () => {
    const get = (VersionStage: 'AWSCURRENT' | 'AWSPREVIOUS') => aws.send(
      new GetSecretValueCommand({ SecretId: arn, VersionStage }),
      { abortSignal: AbortSignal.timeout(5000) },
    );
    try {
      const [current, previous] = await Promise.all([
        get('AWSCURRENT'),
        get('AWSPREVIOUS').catch((error: unknown) => {
          if (error instanceof ResourceNotFoundException) return undefined;
          throw error;
        }),
      ]);
      const currentValue = current.SecretString?.trim();
      if (!currentValue || currentValue.length < 32 || !current.VersionId) {
        throw new Error(`Invalid Secrets Manager value configured for ${name}.`);
      }
      if (previous?.VersionId === current.VersionId) throw new Error('Secret stages changed during retrieval. Retry.');
      if (previous && (!previous.SecretString || previous.SecretString.trim().length < 32)) {
        throw new Error(`Invalid previous Secrets Manager value configured for ${name}.`);
      }
      entry.value = { current: currentValue, previous: previous?.SecretString?.trim(), versionId: current.VersionId };
      entry.expiresAt = Date.now() + TTL_MS;
      return entry.value;
    } finally {
      entry.pending = undefined;
    }
  })();
  cache.set(arn, entry);
  return entry.pending;
}

export async function prepareCryptoSecrets(): Promise<void> {
  await Promise.all([loadRuntimeSecret('MFA_SIGNING_SECRET'), loadRuntimeSecret('TOKEN_ENCRYPTION_SECRET')]);
}

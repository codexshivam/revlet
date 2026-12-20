import { z } from 'zod';

export type MigrationSourceType =
  | 'google_workspace'
  | 'google_oauth'
  | 'microsoft_365'
  | 'imap'
  | 'archive';

export type MigrationBatchStatus =
  | 'draft'
  | 'preflight'
  | 'queued'
  | 'running'
  | 'paused'
  | 'synced_awaiting_cutover'
  | 'delta_running'
  | 'completed'
  | 'completed_with_errors'
  | 'cancelled'
  | 'failed';

export type MigrationMailboxStatus =
  | 'queued'
  | 'discovering'
  | 'syncing'
  | 'paused'
  | 'synced'
  | 'delta_syncing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface ImapProviderPreset {
  id: string;
  label: string;
  host: string;
  port: number;
  tlsMode: 'tls' | 'starttls';
  hint: string;
}

export const IMAP_PROVIDER_PRESETS: ImapProviderPreset[] = [
  {
    id: 'google',
    label: 'Gmail / Google Workspace (IMAP)',
    host: 'imap.gmail.com',
    port: 993,
    tlsMode: 'tls',
    hint: 'Use Google Workspace Domain-Wide Delegation for bulk moves, or an App Password for single IMAP accounts.',
  },
  {
    id: 'microsoft',
    label: 'Microsoft 365 / Outlook',
    host: 'outlook.office365.com',
    port: 993,
    tlsMode: 'tls',
    hint: 'Recommended: use the native Microsoft 365 OAuth connector instead of legacy IMAP.',
  },
  {
    id: 'zoho_global',
    label: 'Zoho Mail (Global)',
    host: 'imap.zoho.com',
    port: 993,
    tlsMode: 'tls',
    hint: 'Enable IMAP access in Zoho Mail Settings and generate an App-Specific Password if 2FA is active.',
  },
  {
    id: 'zoho_in',
    label: 'Zoho Mail (India .in)',
    host: 'imappro.zoho.in',
    port: 993,
    tlsMode: 'tls',
    hint: 'For Zoho India workspaces; enable IMAP in Zoho Mail Control Panel.',
  },
  {
    id: 'fastmail',
    label: 'Fastmail',
    host: 'imap.fastmail.com',
    port: 993,
    tlsMode: 'tls',
    hint: 'Create a dedicated IMAP App Password under Settings → Privacy & Security → Integrations.',
  },
  {
    id: 'icloud',
    label: 'iCloud Mail',
    host: 'imap.mail.me.com',
    port: 993,
    tlsMode: 'tls',
    hint: 'Requires an Apple ID App-Specific Password (appleid.apple.com).',
  },
  {
    id: 'yahoo',
    label: 'Yahoo Mail',
    host: 'imap.mail.yahoo.com',
    port: 993,
    tlsMode: 'tls',
    hint: 'Requires a Yahoo App Password generated in Account Security.',
  },
  {
    id: 'rackspace',
    label: 'Rackspace Email',
    host: 'secure.emailsrvr.com',
    port: 993,
    tlsMode: 'tls',
    hint: 'Standard Rackspace IMAP over TLS (port 993).',
  },
  {
    id: 'custom',
    label: 'Custom IMAP / cPanel / Dovecot',
    host: '',
    port: 993,
    tlsMode: 'tls',
    hint: 'Enter your mail server hostname (e.g., mail.yourdomain.com) on port 993 (TLS) or 143 (STARTTLS).',
  },
];

export interface MigrationBatchRecord {
  id: string;
  name: string;
  sourceType: MigrationSourceType;
  status: MigrationBatchStatus;
  waveName?: string;
  targetDomains: string[];
  sourceConfig: {
    host?: string;
    port?: number;
    tlsMode?: 'tls' | 'starttls';
    tenantId?: string;
    adminEmail?: string;
    providerPreset?: string;
    googleAuthMode?: 'revlet_managed_dwd' | 'byo_service_account' | 'single_oauth';
    imapAuthMode?: 'per_user' | 'master_user';
  };
  options: {
    dateRangeStart: string | null;
    dateRangeEnd: string | null;
    excludeSpam: boolean;
    excludeTrash: boolean;
    excludeFolders: string[];
    autoCreateMailboxes: boolean;
    maxConcurrentMailboxes: number;
    scheduleWindowUtc?: { startHour: number; endHour: number } | null;
  };
  stats: {
    totalMailboxes: number;
    completedMailboxes: number;
    failedMailboxes: number;
    estimatedMessages: number;
    migratedMessages: number;
    skippedDuplicates: number;
    failedMessages: number;
    migratedBytes: number;
    throughputMsgsPerMin: number;
  };
  cutover: {
    mxVerifiedAt: string | null;
    lastDeltaSyncAt: string | null;
    deltaSyncCount: number;
    credentialsPurgedAt: string | null;
  };
  createdByUid: string;
  createdByEmail: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface MigrationMailboxTask {
  id: string;
  batchId: string;
  sourceEmail: string;
  targetEmail: string;
  targetDomain: string;
  targetUserId: string | null;
  wave: string;
  status: MigrationMailboxStatus;
  progress: {
    totalFolders: number;
    completedFolders: number;
    currentFolder: string | null;
    estimatedMessages: number;
    migratedMessages: number;
    skippedDuplicates: number;
    failedMessages: number;
    migratedBytes: number;
    percent: number;
  };
  watermark: {
    archive?: { offset: number; migratedMessages: number; skippedDuplicates: number; migratedBytes: number };
    gmailHistoryId?: string;
    graphDeltaLinks?: Record<string, string>;
    imapFolderUids?: Record<string, { uidValidity: number; lastUid: number }>;
    dedupIndexR2Key?: string;
  };
  lastError?: string | null;
  archiveStoragePath?: string | null;
  archiveExt?: 'mbox' | 'eml' | null;
  enqueuedAt?: string | null;
  workerLeaseId?: string | null;
  workerHeartbeatAt?: string | null;
  startedAt: string | null;
  lastSyncedAt: string | null;
  completedAt: string | null;
}

export interface MigrationErrorRecord {
  id: string;
  mailboxTaskId: string;
  sourceEmail: string;
  folder: string;
  sourceMessageId: string;
  subject: string | null;
  receivedAt: string | null;
  errorCode: 'OVERSIZED_MESSAGE' | 'CORRUPT_MIME' | 'SOURCE_RATE_LIMIT' | 'JMAP_REJECTED' | 'AUTH_FAILED' | 'UNKNOWN';
  errorMessage: string;
  retryable: boolean;
  retriedAt: string | null;
  createdAt: string;
}

export interface MigrationCompletionCertificate {
  certificateId: string;
  orgId: string;
  batchId: string;
  batchName: string;
  sourceType: MigrationSourceType;
  targetDomains: string[];
  totalMailboxes: number;
  completedMailboxes: number;
  migratedMessages: number;
  skippedDuplicates: number;
  failedMessages: number;
  migratedBytes: number;
  startedAt: string;
  completedAt: string;
  credentialsPurgedAt: string;
  issuedByUid: string;
  issuedByEmail: string;
  signatureHmac: string;
}

export const MailboxMappingInputSchema = z.object({
  sourceEmail: z.string().trim().email().max(320),
  targetEmail: z.string().trim().email().max(320),
  sourcePassword: z.string().max(512).optional(),
  wave: z.string().trim().min(1).max(64).default('Wave 1'),
  autoCreate: z.boolean().optional(),
  archiveId: z.string().trim().max(128).optional(),
  archiveR2Key: z.string().max(512).optional(),
});

export const LaunchMigrationBatchSchema = z.object({
  name: z.string().trim().min(2).max(120),
  sourceType: z.enum(['google_workspace', 'google_oauth', 'microsoft_365', 'imap', 'archive']),
  waveName: z.string().trim().max(64).optional(),
  sourceConfig: z.object({
    host: z.string().trim().max(255).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    tlsMode: z.enum(['tls', 'starttls']).optional(),
    tenantId: z.string().trim().max(128).optional(),
    adminEmail: z.string().trim().max(320).optional(),
    providerPreset: z.string().trim().max(64).optional(),
    googleAuthMode: z.enum(['revlet_managed_dwd', 'byo_service_account', 'single_oauth']).optional(),
    imapAuthMode: z.enum(['per_user', 'master_user']).optional(),
  }),
  credentials: z.object({
    masterPassword: z.string().max(1024).optional(),
    serviceAccountJson: z.string().max(16384).optional(),
    oauthRefreshToken: z.string().max(4096).optional(),
    entraClientSecret: z.string().max(1024).optional(),
  }).optional(),
  options: z.object({
    dateRangeStart: z.string().nullable().default(null),
    dateRangeEnd: z.string().nullable().default(null),
    excludeSpam: z.boolean().default(true),
    excludeTrash: z.boolean().default(true),
    excludeFolders: z.array(z.string().trim().max(128)).max(50).default([]),
    autoCreateMailboxes: z.boolean().default(false),
    maxConcurrentMailboxes: z.number().int().min(1).max(50).default(5),
    scheduleWindowUtc: z.object({
      startHour: z.number().int().min(0).max(23),
      endHour: z.number().int().min(0).max(23),
    }).nullable().optional(),
  }),
  mappings: z.array(MailboxMappingInputSchema).min(1).max(50000),
});

export type MailboxMappingInput = z.infer<typeof MailboxMappingInputSchema>;
export type LaunchMigrationBatchInput = z.infer<typeof LaunchMigrationBatchSchema>;

export interface ParsedCsvRow {
  rowNumber: number;
  sourceEmail: string;
  targetEmail: string;
  hasPassword: boolean;
  sourcePassword?: string;
  wave: string;
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export interface CsvValidationResult {
  totalRows: number;
  validRows: number;
  invalidRows: number;
  duplicateTargets: number;
  rows: ParsedCsvRow[];
  globalErrors: string[];
}

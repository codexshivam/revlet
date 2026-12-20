export function archiveCheckpoint(value: unknown) {
  const raw = value as Record<string, unknown> | undefined;
  const keys = ['offset', 'migratedMessages', 'skippedDuplicates', 'migratedBytes'];
  if (!raw || !keys.every(k => Number.isSafeInteger(raw[k]) && Number(raw[k]) >= 0)) return null;
  if (Number(raw.migratedMessages) + Number(raw.skippedDuplicates) > Number(raw.offset)) return null;
  return Object.fromEntries(keys.map(k => [k, Number(raw[k])]));
}

export function exhaustedDelivery(batch: Record<string, any>, task: Record<string, any>,
  enqueuedAt: string, now: number) {
  if (!Number.isFinite(Date.parse(enqueuedAt)) || (task.enqueuedAt && task.enqueuedAt !== enqueuedAt) ||
      !['queued', 'running', 'delta_running'].includes(batch.status) ||
      !['queued', 'syncing', 'delta_syncing'].includes(task.status)) return 'skip';
  if (task.workerLeaseId && Date.parse(task.workerHeartbeatAt) > now - 120_000) return 'busy';
  const failed = Number(batch.stats.failedMailboxes || 0) + 1;
  const complete = failed + Number(batch.stats.completedMailboxes || 0) === batch.stats.totalMailboxes;
  const nowIso = new Date(now).toISOString();
  return {
    task: { status: 'failed', workerLeaseId: null, completedAt: nowIso, updatedAt: nowIso,
      lastError: 'Migration delivery failed. Check the source and destination, then retry this mailbox.' },
    batch: { 'stats.failedMailboxes': failed, updatedAt: nowIso,
      ...(complete ? { status: 'completed_with_errors' } : {}) },
  };
}

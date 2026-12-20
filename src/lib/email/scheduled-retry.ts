// Keep the existing payload hash compatible with messages already in the queue.
// These fields affect delivery but were not included in that hash.
export function matchesScheduledRetry(
  prior: Record<string, unknown> | undefined,
  request: Record<string, unknown>,
  payloadHash: string,
): boolean {
  return prior?.status === 'scheduled' && prior.deliveryState !== 'unknown'
    && prior.payloadHash === payloadHash
    && prior.sendAt === request.sendAt
    && prior.fromEmail === request.fromEmail && prior.fromName === request.fromName
    && prior.mcpTokenHash === request.mcpTokenHash
    && JSON.stringify(prior.inReplyTo ?? []) === JSON.stringify(request.inReplyTo ?? [])
    && JSON.stringify(prior.references ?? []) === JSON.stringify(request.references ?? []);
}

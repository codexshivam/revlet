import { toast } from '@/hooks/use-toast';

export function isClientOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/**
 * Guards client-initiated mutations when the browser is offline.
 * Returns true if offline (and shows a toast) so callers can abort cleanly.
 */
export function guardOfflineAction(actionDescription?: string): boolean {
  if (!isClientOffline()) return false;
  toast({
    variant: 'destructive',
    title: 'You’re offline',
    description: actionDescription
      ? `Reconnect to the internet to ${actionDescription}.`
      : 'Reconnect to the internet to complete this action.',
  });
  return true;
}

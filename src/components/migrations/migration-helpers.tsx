import { Badge } from "@/components/ui/badge"
import type { MigrationBatchStatus, MigrationMailboxStatus, MigrationSourceType } from "@/lib/migrations/types"

export const SOURCE_TYPE_LABELS: Record<MigrationSourceType, string> = {
  google_workspace: "Google Workspace (DWD)",
  google_oauth: "Gmail (OAuth)",
  microsoft_365: "Microsoft 365",
  imap: "IMAP Server",
  archive: "Archive (.mbox / .eml)",
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B"
  const units = ["B", "KB", "MB", "GB", "TB"]
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  const val = bytes / Math.pow(1024, idx)
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`
}

export function MigrationStatusBadge({ status }: { status: MigrationBatchStatus | MigrationMailboxStatus }) {
  const styles: Record<string, { label: string; className: string }> = {
    draft: { label: "Draft", className: "bg-muted text-muted-foreground border-border" },
    preflight: { label: "Preflight", className: "bg-muted text-muted-foreground border-border" },
    queued: { label: "Queued", className: "bg-muted text-muted-foreground border-border" },
    discovering: { label: "Discovering", className: "bg-muted text-foreground border-border" },
    running: { label: "Syncing", className: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20" },
    syncing: { label: "Syncing", className: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20" },
    delta_running: { label: "Delta Sync", className: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20" },
    delta_syncing: { label: "Delta Sync", className: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20" },
    paused: { label: "Paused", className: "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20" },
    synced_awaiting_cutover: { label: "Ready for Cutover", className: "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20" },
    synced: { label: "Synced", className: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20" },
    completed: { label: "Completed", className: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20" },
    completed_with_errors: { label: "Completed w/ Errors", className: "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20" },
    failed: { label: "Failed", className: "bg-red-500/10 text-red-600 dark:text-red-400 border-red-500/20" },
    cancelled: { label: "Cancelled", className: "bg-muted text-muted-foreground border-border" },
  }

  const cfg = styles[status] || { label: status, className: "bg-muted text-muted-foreground border-border" }
  return (
    <Badge variant="outline" className={`font-medium text-[11px] px-2 py-0.5 ${cfg.className}`}>
      {cfg.label}
    </Badge>
  )
}

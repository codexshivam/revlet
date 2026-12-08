export function OverviewRouteSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Loading"
      className="w-full space-y-6 animate-pulse py-2"
    >
      <div className="space-y-2">
        <div className="h-7 w-48 rounded-lg bg-muted" />
        <div className="h-4 w-72 max-w-full rounded-md bg-muted" />
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="h-32 rounded-xl border border-border/70 bg-card" />
        <div className="h-32 rounded-xl border border-border/70 bg-card" />
      </div>
      <div className="h-56 rounded-xl border border-border/70 bg-card" />
    </div>
  )
}

export function TableRouteSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Loading"
      className="w-full space-y-5 animate-pulse py-2"
    >
      <div className="flex items-center justify-between gap-4">
        <div className="space-y-2">
          <div className="h-7 w-44 rounded-lg bg-muted" />
          <div className="h-4 w-64 max-w-full rounded-md bg-muted" />
        </div>
        <div className="h-9 w-28 rounded-lg bg-muted/70" />
      </div>
      <div className="rounded-xl border border-border/70 bg-card p-4 space-y-3">
        <div className="h-9 w-full rounded-lg bg-muted" />
        <div className="h-12 w-full rounded-lg bg-background" />
        <div className="h-12 w-full rounded-lg bg-background" />
        <div className="h-12 w-full rounded-lg bg-background" />
      </div>
    </div>
  )
}

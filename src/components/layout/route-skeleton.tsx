export function OverviewRouteSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Loading"
      className="w-full space-y-6 animate-pulse py-2"
    >
      <div className="space-y-2">
        <div className="h-7 w-48 rounded-lg bg-slate-200/80" />
        <div className="h-4 w-72 max-w-full rounded-md bg-slate-100" />
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="h-32 rounded-xl border border-slate-200/70 bg-white" />
        <div className="h-32 rounded-xl border border-slate-200/70 bg-white" />
      </div>
      <div className="h-56 rounded-xl border border-slate-200/70 bg-white" />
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
          <div className="h-7 w-44 rounded-lg bg-slate-200/80" />
          <div className="h-4 w-64 max-w-full rounded-md bg-slate-100" />
        </div>
        <div className="h-9 w-28 rounded-lg bg-slate-200/70" />
      </div>
      <div className="rounded-xl border border-slate-200/70 bg-white p-4 space-y-3">
        <div className="h-9 w-full rounded-lg bg-slate-100" />
        <div className="h-12 w-full rounded-lg bg-slate-50" />
        <div className="h-12 w-full rounded-lg bg-slate-50" />
        <div className="h-12 w-full rounded-lg bg-slate-50" />
      </div>
    </div>
  )
}

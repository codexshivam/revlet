import * as React from "react"
import { cn } from "@/lib/utils"

interface PageHeaderProps {
  title: string
  description?: React.ReactNode
  actions?: React.ReactNode
  className?: string
}

export function PageHeader({ title, description, actions, className }: PageHeaderProps) {
  return (
    <header
      className={cn(
        "flex flex-col sm:flex-row sm:items-end sm:justify-between gap-3 sm:gap-4",
        className
      )}
    >
      <div className="min-w-0 space-y-1">
        <h1 className="break-words text-2xl font-semibold leading-tight tracking-tight text-foreground">
          {title}
        </h1>
        {description && <div className="text-sm leading-relaxed text-muted-foreground">{description}</div>}
      </div>
      {actions && (
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 sm:justify-end shrink-0">
          {actions}
        </div>
      )}
    </header>
  )
}

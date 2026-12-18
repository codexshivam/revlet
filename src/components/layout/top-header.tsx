"use client"

import * as React from "react"
import { usePathname } from "next/navigation"
import { LifeBuoy, Menu, Search } from "lucide-react"
import { Button } from "@/components/ui/button"
import { OrgSelector } from "@/components/org/org-selector"
import { RecursiveSidebar } from "@/components/layout/recursive-sidebar"
import { Sheet, SheetContent, SheetTrigger, SheetTitle } from "@/components/ui/sheet"
import Link from "next/link"

export function TopHeader() {
  const [mobileOpen, setMobileOpen] = React.useState(false)
  const pathname = usePathname()

  React.useEffect(() => {
    setMobileOpen(false)
  }, [pathname])

  return (
    <header className="h-workspace-header border-b border-border bg-card flex items-center justify-between gap-3 px-4 sm:px-6 lg:px-8 shrink-0 sticky top-0 z-30">
      {/* 1. Mobile Menu + Organization Selector */}
      <div className="flex items-center gap-2.5 min-w-0 flex-1">
        <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
          <SheetTrigger asChild>
            <Button
              variant="outline"
              size="icon-sm"
              className="lg:hidden size-9 text-muted-foreground hover:text-foreground border-border bg-card hover:bg-muted rounded-lg shrink-0"
              aria-label="Open navigation menu"
            >
              <Menu className="w-4 h-4" />
            </Button>
          </SheetTrigger>
          <SheetContent side="left" className="p-0 w-64 border-r border-border bg-background">
            <SheetTitle className="sr-only">Navigation menu</SheetTitle>
            <RecursiveSidebar mobile onNavigate={() => setMobileOpen(false)} />
          </SheetContent>
        </Sheet>

        <OrgSelector compact />
      </div>

      {/* 2. Platform Utility Actions */}
      <div className="flex items-center gap-2 shrink-0">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => window.dispatchEvent(new CustomEvent("revlet:open-command-palette"))}
          aria-label="Open quick navigation command palette"
          className="group inline-flex h-9 px-2.5 sm:px-3 text-xs font-medium gap-2 text-muted-foreground border-border bg-muted/40 hover:bg-muted hover:text-foreground rounded-lg transition-colors"
        >
          <Search className="size-3.5 text-muted-foreground group-hover:text-foreground transition-colors" aria-hidden="true" />
          <span className="hidden sm:inline">Quick jump</span>
          <kbd className="hidden sm:inline-grid rounded border border-border bg-card min-h-5 place-items-center px-1.5 font-mono text-[11px] font-medium text-muted-foreground group-hover:text-foreground transition-colors">
            ⌘K
          </kbd>
        </Button>
        <Button
          asChild
          variant="outline"
          size="sm"
          className="group h-9 px-2.5 sm:px-3 text-xs font-medium gap-2 text-muted-foreground border-border bg-card hover:text-foreground hover:bg-muted rounded-lg transition-colors"
        >
          <Link href="/support" aria-label="Help & Support">
            <LifeBuoy className="size-3.5 text-muted-foreground group-hover:text-foreground transition-colors" aria-hidden="true" />
            <span className="hidden sm:inline">Support</span>
          </Link>
        </Button>
      </div>
    </header>
  )
}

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
    <header className="h-workspace-header border-b border-border bg-card flex items-center justify-between gap-2 px-4 sm:px-6 xl:px-8 shrink-0 relative z-30">
      {/* 1. Mobile Menu + Brand & Organization Selector */}
      <div className="flex items-center gap-2 min-w-0 flex-1">
        <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
          <SheetTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="lg:hidden size-control text-muted-foreground hover:bg-muted rounded-lg shrink-0"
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

      {/* 2. Platform Actions (Desktop only) */}
      <div className="hidden md:flex items-center gap-2 shrink-0">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => window.dispatchEvent(new CustomEvent("revlet:open-command-palette"))}
          aria-label="Open quick navigation command palette"
          className="group inline-flex h-control-sm px-4 text-xs font-normal gap-2 text-muted-foreground border-border bg-muted/70 hover:bg-muted hover:text-foreground rounded-lg transition-all duration-150"
        >
          <Search className="size-4 text-muted-foreground group-hover:text-foreground transition-all duration-150" aria-hidden="true" />
          <span>Quick jump</span>
          <kbd className="rounded border border-border bg-card inline-grid min-h-6 place-items-center px-2 text-xs font-medium text-muted-foreground group-hover:border-ring group-hover:text-foreground transition-colors duration-150">
            ⌘K
          </kbd>
        </Button>
        <Button
          asChild
          variant="ghost"
          size="sm"
          className="group h-control-sm px-4 text-xs font-medium gap-2 text-muted-foreground hover:text-foreground hover:bg-muted rounded-lg transition-all duration-150"
        >
          <Link href="/support" aria-label="Help & Support">
            <LifeBuoy className="size-4 text-muted-foreground group-hover:text-foreground transition-all duration-200" aria-hidden="true" />
            <span>Support</span>
          </Link>
        </Button>
      </div>
    </header>
  )
}

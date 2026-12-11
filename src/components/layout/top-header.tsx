"use client"

import * as React from "react"
import { usePathname, useRouter } from "next/navigation"
import { LifeBuoy, Menu, Search, CircleUserRound } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useAuth, useUser } from "@/firebase"
import { useTheme } from "@/components/theme/theme-provider"
import { signOutSession } from "@/lib/session-signout"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { RecursiveSidebar } from "@/components/layout/recursive-sidebar"
import { Sheet, SheetContent, SheetTrigger, SheetTitle } from "@/components/ui/sheet"
import Link from "next/link"

export function TopHeader() {
  const [mobileOpen, setMobileOpen] = React.useState(false)
  const pathname = usePathname()
  const router = useRouter()
  const auth = useAuth()
  const { user } = useUser()
  const { resolvedTheme, setTheme } = useTheme()
  const [signOutError, setSignOutError] = React.useState(false)

  async function signOut() {
    setSignOutError(false)
    try {
      await signOutSession(auth)
      router.replace("/login")
    } catch {
      setSignOutError(true)
    }
  }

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

        <Link href="/home" className="truncate text-sm font-semibold text-foreground">Revlet <span className="font-medium text-muted-foreground">Mail Admin</span></Link>
      </div>

      {/* 2. Platform Actions (Desktop only) */}
      <div className="flex items-center gap-2 shrink-0">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => window.dispatchEvent(new CustomEvent("revlet:open-command-palette"))}
          aria-label="Open quick navigation command palette"
          className="group inline-flex h-control-sm px-2 sm:px-4 text-xs font-normal gap-2 text-muted-foreground border-border bg-muted/70 hover:bg-muted hover:text-foreground rounded-lg transition-all duration-150"
        >
          <Search className="size-4 text-muted-foreground group-hover:text-foreground transition-all duration-150" aria-hidden="true" />
          <span className="hidden sm:inline">Search</span>
          <kbd className="hidden sm:inline-grid rounded border border-border bg-card min-h-6 place-items-center px-2 text-xs font-medium text-muted-foreground group-hover:border-ring group-hover:text-foreground transition-colors duration-150">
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
            <span className="hidden sm:inline">Support</span>
          </Link>
        </Button>
        {user && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="Admin account menu"><CircleUserRound className="size-5" /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem asChild><Link href="/settings">Profile and security</Link></DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}>
                {resolvedTheme === "dark" ? "Light theme" : "Dark theme"}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void signOut()}>Sign out</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {signOutError && <span role="alert" className="text-sm text-destructive">Could not sign out. Try again.</span>}
      </div>
    </header>
  )
}

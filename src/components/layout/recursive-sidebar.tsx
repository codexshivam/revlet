"use client"

import Image from "next/image"
import Link from "next/link"
import { usePathname } from "next/navigation"
import { adminNavigation } from "@/components/layout/admin-navigation"
import { cn } from "@/lib/utils"

export function RecursiveSidebar({ mobile = false, onNavigate }: { mobile?: boolean; onNavigate?: () => void }) {
  const pathname = usePathname()
  const main = adminNavigation.slice(0, -2)
  const footer = adminNavigation.slice(-2)

  const links = (items: typeof adminNavigation) => items.map(({ href, title, icon: Icon }) => {
    const active = pathname === href
    return (
      <Link
        key={href}
        href={href}
        onClick={onNavigate}
        aria-current={active ? "page" : undefined}
        className={cn(
          "flex items-center gap-2.5 rounded-lg px-3 text-sm hover:bg-muted",
          mobile ? "min-h-control-lg" : "min-h-control",
          active ? "bg-muted font-semibold text-foreground" : "text-muted-foreground"
        )}
      >
        <Icon className="size-4 shrink-0" aria-hidden="true" />
        {title}
      </Link>
    )
  })

  return (
    <aside className={cn("w-60 shrink-0 flex-col border-r border-border bg-background", mobile
      ? "flex h-full w-full border-0" : "sticky top-0 hidden h-screen lg:flex")}>
      <Link href="/home" onClick={onNavigate} className="flex h-workspace-header shrink-0 items-center gap-2 px-5 font-bold">
        <Image src="/brand/revlet-mark.svg" alt="" width={24} height={24} className="size-6 dark:invert" />
        Revlet
      </Link>
      <nav aria-label="Primary navigation" className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-3 py-3">
        {links(main)}
      </nav>
      <nav aria-label="Administration" className="space-y-0.5 border-t border-border p-3">
        {links(footer)}
      </nav>
    </aside>
  )
}

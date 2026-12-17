"use client"

import * as React from "react"
import Link from "next/link"
import { usePathname } from "next/navigation"
import {
  Globe,
  Users,
  Settings,
  LayoutDashboard,
  Mail,
  ArrowRightLeft,
  ExternalLink,
  LifeBuoy,
} from "lucide-react"
import { cn } from "@/lib/utils"

interface NavItem {
  title: string
  href: string
  matchPrefixes: string[]
  icon: React.ElementType
  badge?: React.ReactNode
}

export function RecursiveSidebar({
  mobile = false,
  onNavigate,
}: {
  mobile?: boolean
  onNavigate?: () => void
}) {
  const pathname = usePathname()

  const isItemActive = (target: NavItem | string) => {
    const prefixes = typeof target === "string" ? [target] : target.matchPrefixes
    return prefixes.some((p) => {
      if (p === "/account/home") {
        return pathname === "/account/home" || pathname === "/" || /^\/orgs\/[^/]+\/overview(?:\/|$)/.test(pathname)
      }
      if (p === "/services/dns") {
        return pathname === "/services/dns" || pathname.startsWith("/services/dns/") || /^\/orgs\/[^/]+\/dns(?:\/|$)/.test(pathname)
      }
      if (p === "/services/email") {
        return pathname === "/services/email" || pathname.startsWith("/services/email/") || /^\/orgs\/[^/]+\/email(?:\/|$)/.test(pathname)
      }
      if (p === "/management/team") {
        return pathname === "/management/team" || pathname.startsWith("/management/team/") || /^\/orgs\/[^/]+\/team(?:\/|$)/.test(pathname)
      }
      if (p === "/management/settings") {
        return pathname === "/management/settings" || pathname.startsWith("/management/settings/") || /^\/orgs\/[^/]+\/settings(?:\/|$)/.test(pathname)
      }
      return pathname === p || pathname.startsWith(`${p}/`)
    })
  }

  const generalItems: NavItem[] = [
    {
      title: "Account Home",
      icon: LayoutDashboard,
      href: "/account/home",
      matchPrefixes: ["/account/home"],
    },
  ]

  const serviceItems: NavItem[] = [
    {
      title: "DNS Management",
      icon: Globe,
      href: "/services/dns",
      matchPrefixes: ["/services/dns"],
    },
    {
      title: "Email Service",
      icon: Mail,
      href: "/services/email",
      matchPrefixes: ["/services/email"],
    },
    {
      title: "Data Migration",
      icon: ArrowRightLeft,
      href: "/migrations",
      matchPrefixes: ["/migrations"],
    },
  ]

  const bottomNavItems: NavItem[] = [
    {
      title: "Team Management",
      icon: Users,
      href: "/management/team",
      matchPrefixes: ["/management/team"],
    },
    {
      title: "Account Settings",
      icon: Settings,
      href: "/management/settings",
      matchPrefixes: ["/management/settings"],
    },
  ]

  const renderNavList = (items: NavItem[]) => (
    <div className="space-y-0.5">
      {items.map((item, idx) => {
        const isActive = isItemActive(item)

        return (
          <Link
            key={idx}
            href={item.href}
            onClick={onNavigate}
            aria-current={isActive ? "page" : undefined}
            className={cn(
              "w-full flex items-center justify-between px-2 rounded-lg text-xs transition-colors duration-150 group",
              mobile ? "h-control-lg" : "h-control",
              isActive
                ? "bg-card text-foreground font-semibold border border-border shadow-xs"
                : "text-muted-foreground hover:bg-muted hover:text-foreground font-medium"
            )}
          >
            <div className="flex items-center gap-2 truncate">
              <item.icon
                aria-hidden="true"
                className={cn(
                  "w-4 h-4 shrink-0 transition-all duration-150",
                  isActive ? "text-foreground stroke-[2]" : "text-muted-foreground group-hover:text-foreground"
                )}
              />
              <span className="truncate">{item.title}</span>
            </div>
            {item.badge}
          </Link>
        )
      })}
    </div>
  )

  return (
    <aside
      className={cn(
        "w-60 bg-background border-r border-border flex flex-col shrink-0 select-none",
        mobile
          ? "w-full border-r-0 h-full max-h-full"
          : "hidden lg:flex h-screen max-h-screen sticky top-0"
      )}
    >
      {/* Brand Lockup */}
      <div className="h-workspace-header px-4 shrink-0 flex items-center justify-between">
        <Link
          href="/account/home"
          onClick={onNavigate}
          className="inline-flex items-center gap-2 hover:opacity-90 transition-opacity"
        >
          <img src="/brand/revlet-mark.svg" alt="Revlet Platform" className="w-6 h-6 shrink-0 dark:invert" />
          <span className="font-bold text-[18px] tracking-tight text-foreground font-headline">
            Revlet
          </span>
        </Link>
      </div>

      {/* Scrollable Navigation Sections */}
      <nav aria-label="Primary navigation" className="flex-1 min-h-0 overflow-y-auto px-4 custom-scrollbar space-y-4 pb-4">
        {/* General */}
        <div>{renderNavList(generalItems)}</div>

        {/* Services */}
        <div>
          <div className="px-2 pb-2 text-xs font-semibold text-muted-foreground">
            Services
          </div>
          {renderNavList(serviceItems)}
        </div>
      </nav>

      {/* Bottom Pinned Items */}
      <div className="p-4 border-t border-border space-y-1 bg-background shrink-0 mt-auto">
        {bottomNavItems.map((item, idx) => {
          const isActive = isItemActive(item)

          return (
            <Link
              key={idx}
              href={item.href}
              onClick={onNavigate}
              aria-current={isActive ? "page" : undefined}
              className={cn(
                "w-full flex items-center gap-2 px-2 rounded-lg text-xs transition-colors duration-150 group",
                mobile ? "h-control-lg" : "h-control",
                isActive
                  ? "bg-card text-foreground font-semibold border border-border shadow-xs"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground font-medium"
              )}
            >
              <item.icon
                aria-hidden="true"
                className={cn(
                  "w-4 h-4 shrink-0 transition-all duration-150",
                  isActive ? "text-foreground stroke-[2]" : "text-muted-foreground group-hover:text-foreground"
                )}
              />
              <span className="truncate">{item.title}</span>
            </Link>
          )
        })}

        {mobile && (
        <Link
          href="/support"
          onClick={onNavigate}
          aria-current={pathname.startsWith("/support") ? "page" : undefined}
          className={cn(
            "w-full flex items-center gap-2 px-2 rounded-lg text-xs transition-colors duration-150 group",
            mobile ? "h-control-lg" : "h-control",
            pathname.startsWith("/support")
              ? "bg-card text-foreground font-semibold border border-border shadow-xs"
              : "text-muted-foreground hover:bg-muted hover:text-foreground font-medium"
          )}
        >
          <LifeBuoy
            aria-hidden="true"
            className={cn(
              "w-4 h-4 shrink-0 transition-all duration-150",
              pathname.startsWith("/support") ? "text-foreground stroke-[2]" : "text-muted-foreground group-hover:text-foreground"
            )}
          />
          <span className="truncate">Support</span>
        </Link>
        )}

        <a
          href="https://mail.revlet.me"
          target="_blank"
          rel="noopener noreferrer"
          onClick={onNavigate}
          className={cn(
            "w-full flex items-center justify-between px-2 rounded-lg text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors duration-150 group",
            mobile ? "h-control-lg" : "h-control"
          )}
          title="Open RevletMail Webmail"
        >
          <div className="flex items-center gap-2 truncate">
            <Mail className="w-4 h-4 shrink-0 text-muted-foreground group-hover:text-foreground transition-all duration-150" />
            <span className="truncate">RevletMail</span>
          </div>
          <ExternalLink className="w-3.5 h-3.5 text-muted-foreground group-hover:text-foreground transition-all duration-150" />
        </a>
      </div>
    </aside>
  )
}

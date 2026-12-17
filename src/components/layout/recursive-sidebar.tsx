"use client"

import * as React from "react"
import Link from "next/link"
import { usePathname, useSearchParams } from "next/navigation"
import {
  Users,
  Settings,
  LayoutDashboard,
  Mail,
  ArrowRightLeft,
  ExternalLink,
  LifeBuoy,
  Inbox,
  Ban,
  ShieldCheck,
  CreditCard,
  Settings2,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { useActiveOrg } from "@/hooks/use-active-org"
import { emailSlugToTab } from "@/lib/org-routes"

interface NavItem {
  title: string
  href: string
  matchPrefixes: string[]
  tabKey?: string
  icon: React.ElementType
  badge?: React.ReactNode
}

function SidebarNavContent({
  mobile,
  onNavigate,
}: {
  mobile: boolean
  onNavigate?: () => void
}) {
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const { activeOrg } = useActiveOrg()

  const isEmailRoute =
    pathname === "/services/email" ||
    pathname.startsWith("/services/email/") ||
    /^\/orgs\/[^/]+\/email(?:\/|$)/.test(pathname)

  const currentEmailTab = isEmailRoute
    ? emailSlugToTab(searchParams?.get("tab")) || "users"
    : null

  const isMailActivated = Boolean(activeOrg?.mailServiceActive)
  const monthlyOutboundLimit = Number(activeOrg?.mailMonthlyLimit || 0)

  const isItemActive = (target: NavItem) => {
    if (target.tabKey && isEmailRoute) {
      return currentEmailTab === target.tabKey
    }
    return target.matchPrefixes.some((p) => {
      if (p === "/account/home") {
        return pathname === "/account/home" || pathname === "/" || /^\/orgs\/[^/]+\/overview(?:\/|$)/.test(pathname)
      }
      if (p === "/services/email") {
        return isEmailRoute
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

  const emailTabItems: NavItem[] =
    activeOrg && !isMailActivated
      ? [
          {
            title: "Setup",
            icon: Mail,
            href: "/services/email",
            matchPrefixes: ["/services/email"],
          },
        ]
      : [
          {
            title: "Email Accounts",
            icon: Mail,
            href: "/services/email?tab=users",
            matchPrefixes: [],
            tabKey: "users",
          },
          {
            title: "Groups",
            icon: Users,
            href: "/services/email?tab=groups",
            matchPrefixes: [],
            tabKey: "groups",
          },
          {
            title: "Shared Inboxes",
            icon: Inbox,
            href: "/services/email?tab=shared-mailboxes",
            matchPrefixes: [],
            tabKey: "shared",
          },
          {
            title: "Paused & Deleted",
            icon: Ban,
            href: "/services/email?tab=suspended",
            matchPrefixes: [],
            tabKey: "suspended",
          },
          ...(monthlyOutboundLimit >= 25000
            ? [
                {
                  title: "Security & Compliance",
                  icon: ShieldCheck,
                  href: "/services/email?tab=governance",
                  matchPrefixes: [],
                  tabKey: "governance",
                },
              ]
            : []),
          {
            title: "Billing & Plan",
            icon: CreditCard,
            href: "/services/email?tab=billing",
            matchPrefixes: [],
            tabKey: "billing",
          },
          {
            title: "Settings",
            icon: Settings2,
            href: "/services/email?tab=settings",
            matchPrefixes: [],
            tabKey: "settings",
          },
        ]

  const serviceItems: NavItem[] = [
    ...emailTabItems,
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
    <>
      <nav aria-label="Primary navigation" className="flex-1 min-h-0 overflow-y-auto px-4 custom-scrollbar space-y-4 pb-4">
        <div>{renderNavList(generalItems)}</div>

        <div>
          <div className="px-2 pb-2 text-xs font-semibold text-muted-foreground">
            {activeOrg && !isMailActivated ? "Email Service" : "Email & Migration"}
          </div>
          {renderNavList(serviceItems)}
        </div>
      </nav>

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
    </>
  )
}

export function RecursiveSidebar({
  mobile = false,
  onNavigate,
}: {
  mobile?: boolean
  onNavigate?: () => void
}) {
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

      <React.Suspense fallback={<div className="flex-1" />}>
        <SidebarNavContent mobile={mobile} onNavigate={onNavigate} />
      </React.Suspense>
    </aside>
  )
}

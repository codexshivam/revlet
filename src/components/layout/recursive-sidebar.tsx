"use client"

import * as React from "react"
import Link from "next/link"
import { usePathname } from "next/navigation"
import {
  Users,
  Settings,
  LayoutDashboard,
  Mail,
  ArrowRightLeft,
  ExternalLink,
  LifeBuoy,
  Inbox,
  Bot,
  Ban,
  ShieldCheck,
  CreditCard,
  Settings2,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { useActiveOrg } from "@/hooks/use-active-org"
import { emailSlugToTab, resolveEmailSection } from "@/lib/org-routes"

interface NavItem {
  title: string
  href: string
  matchPrefixes: string[]
  sectionKey?: string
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
  const { activeOrg } = useActiveOrg()

  const emailPathSection =
    pathname.match(/^\/services\/email\/([^/]+)/)?.[1] ||
    pathname.match(/^\/orgs\/[^/]+\/email\/([^/]+)/)?.[1] ||
    null

  const isEmailRoot = pathname === "/services/email" || /^\/orgs\/[^/]+\/email\/?$/.test(pathname)
  const currentEmailSection = emailPathSection ? resolveEmailSection(emailSlugToTab(emailPathSection)).section : isEmailRoot ? "users" : null

  const isMailActivated = Boolean(activeOrg?.mailServiceActive)
  const monthlyOutboundLimit = Number(activeOrg?.mailMonthlyLimit || 0)

  const isItemActive = (target: NavItem) => {
    if (target.sectionKey && currentEmailSection) {
      return currentEmailSection === target.sectionKey
    }
    return target.matchPrefixes.some((p) => {
      if (p === "/account/home") {
        return pathname === "/account/home" || pathname === "/" || /^\/orgs\/[^/]+\/overview(?:\/|$)/.test(pathname)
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

  const emailPageItems: NavItem[] =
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
            title: "Users & Alias",
            icon: Mail,
            href: "/services/email/users",
            matchPrefixes: ["/services/email/users"],
            sectionKey: "users",
          },
          {
            title: "Groups",
            icon: Users,
            href: "/services/email/groups",
            matchPrefixes: ["/services/email/groups"],
            sectionKey: "groups",
          },
          {
            title: "Shared Inboxes",
            icon: Inbox,
            href: "/services/email/shared-mailboxes",
            matchPrefixes: ["/services/email/shared-mailboxes"],
            sectionKey: "shared",
          },
          {
            title: "Agent Inboxes",
            icon: Bot,
            href: "/services/email/agent-inboxes",
            matchPrefixes: ["/services/email/agent-inboxes"],
            sectionKey: "agents",
          },
          {
            title: "Paused & Deleted",
            icon: Ban,
            href: "/services/email/suspended",
            matchPrefixes: ["/services/email/suspended"],
            sectionKey: "suspended",
          },
          {
            title: "Email Logs",
            icon: ShieldCheck,
            href: "/services/email/logs",
            matchPrefixes: ["/services/email/logs"],
            sectionKey: "logs",
          },
          ...(monthlyOutboundLimit >= 25000
            ? [
                {
                  title: "Security & Compliance",
                  icon: ShieldCheck,
                  href: "/services/email/governance",
                  matchPrefixes: ["/services/email/governance"],
                  sectionKey: "governance",
                },
              ]
            : []),
          {
            title: "Usage & Subscription",
            icon: CreditCard,
            href: "/services/email/billing",
            matchPrefixes: ["/services/email/billing"],
            sectionKey: "billing",
          },
        ]

  const serviceItems: NavItem[] = [
    ...emailPageItems,
    {
      title: "Data Migration",
      icon: ArrowRightLeft,
      href: "/migrations",
      matchPrefixes: ["/migrations"],
    },
    ...(!activeOrg || isMailActivated
      ? [
          {
            title: "Email Settings",
            icon: Settings2,
            href: "/services/email/settings",
            matchPrefixes: ["/services/email/settings"],
            sectionKey: "settings",
          },
        ]
      : []),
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
          <img src="/brand/revlet-mark.svg" alt="Revlet Admin Center" className="w-6 h-6 shrink-0 dark:invert" />
          <span className="font-bold text-[17px] tracking-tight text-foreground font-headline">
            Admin Center
          </span>
        </Link>
      </div>

      {/* Scrollable Navigation Sections */}
      <nav aria-label="Primary navigation" className="flex-1 min-h-0 overflow-y-auto px-4 custom-scrollbar space-y-4 pb-4">
        <div className="border-y border-border py-3">{renderNavList(generalItems)}</div>
        {renderNavList(serviceItems)}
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

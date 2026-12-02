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
  ExternalLink,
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
              "w-full flex items-center justify-between px-2.5 rounded-lg text-xs transition-all duration-150 active:scale-[0.98] group",
              mobile ? "h-11" : "h-[34px]",
              isActive
                ? "bg-white text-slate-950 font-semibold border border-slate-200 shadow-xs"
                : "text-slate-700 hover:bg-slate-100 hover:text-slate-950 font-medium"
            )}
          >
            <div className="flex items-center gap-2.5 truncate">
              <item.icon
                aria-hidden="true"
                className={cn(
                  "w-4 h-4 shrink-0 transition-all duration-150 group-hover:scale-110",
                  isActive ? "text-slate-950 stroke-[2]" : "text-slate-500 group-hover:text-slate-700"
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
        "w-60 bg-slate-50 border-r border-slate-200 flex flex-col shrink-0 select-none",
        mobile
          ? "w-full border-r-0 h-full max-h-full"
          : "hidden lg:flex h-screen max-h-screen sticky top-0"
      )}
    >
      {/* Brand Lockup */}
      <div className="px-5 pt-5 pb-4 shrink-0 flex items-center justify-between">
        <Link
          href="/account/home"
          onClick={onNavigate}
          className="inline-flex items-center gap-2.5 hover:opacity-90 transition-opacity"
        >
          <img src="/brand/revlet-mark.svg" alt="Revlet Platform" className="w-6 h-6 shrink-0" />
          <span className="font-bold text-[18px] tracking-tight text-slate-950 font-headline">
            Revlet
          </span>
        </Link>
      </div>

      {/* Scrollable Navigation Sections */}
      <nav aria-label="Primary navigation" className="flex-1 min-h-0 overflow-y-auto px-3 custom-scrollbar space-y-4 pb-3">
        {/* General */}
        <div>{renderNavList(generalItems)}</div>

        {/* Services */}
        <div>
          <div className="px-2.5 pb-1 text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
            Services
          </div>
          {renderNavList(serviceItems)}
        </div>
      </nav>

      {/* Bottom Pinned Items */}
      <div className="p-3 border-t border-slate-200 space-y-1 bg-slate-50 shrink-0 mt-auto">
        {bottomNavItems.map((item, idx) => {
          const isActive = isItemActive(item)

          return (
            <Link
              key={idx}
              href={item.href}
              onClick={onNavigate}
              aria-current={isActive ? "page" : undefined}
              className={cn(
                "w-full flex items-center gap-2.5 px-2.5 rounded-lg text-xs transition-all duration-150 active:scale-[0.98] group",
                mobile ? "h-11" : "h-[34px]",
                isActive
                  ? "bg-white text-slate-950 font-semibold border border-slate-200 shadow-xs"
                  : "text-slate-700 hover:bg-slate-100 hover:text-slate-950 font-medium"
              )}
            >
              <item.icon
                aria-hidden="true"
                className={cn(
                  "w-4 h-4 shrink-0 transition-all duration-150 group-hover:scale-110",
                  isActive ? "text-slate-950 stroke-[2]" : "text-slate-500 group-hover:text-slate-700"
                )}
              />
              <span className="truncate">{item.title}</span>
            </Link>
          )
        })}

        <a
          href="https://mail.revlet.me"
          target="_blank"
          rel="noopener noreferrer"
          onClick={onNavigate}
          className={cn(
            "w-full flex items-center justify-between px-2.5 rounded-lg text-xs font-medium text-slate-700 hover:bg-slate-100 hover:text-slate-950 transition-all duration-150 active:scale-[0.98] group",
            mobile ? "h-11" : "h-[34px]"
          )}
          title="Open RevletMail Webmail"
        >
          <div className="flex items-center gap-2.5 truncate">
            <Mail className="w-4 h-4 shrink-0 text-slate-500 group-hover:text-slate-700 group-hover:scale-110 transition-all duration-150" />
            <span className="truncate">RevletMail</span>
          </div>
          <ExternalLink className="w-3.5 h-3.5 text-slate-400 group-hover:text-slate-600 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 transition-all duration-150" />
        </a>
      </div>
    </aside>
  )
}

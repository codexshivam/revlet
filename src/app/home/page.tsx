"use client"

import Link from "next/link"
import { useEffect, useState } from "react"
import { listMailGroups, listMailUsers, getMailServiceState } from "@/app/actions/email-service"
import { DashboardShell } from "@/components/layout/dashboard-shell"
import { PageHeader } from "@/components/layout/page-header"
import { useUser } from "@/firebase"
import { useActiveOrg } from "@/hooks/use-active-org"

const cards = [
  { title: "Email Accounts", href: "/accounts", links: [["Manage email accounts", "/accounts"], ["Review suspended accounts", "/suspended"], ["Restore deleted accounts", "/deleted"]] },
  { title: "Billing", href: "/billing", links: [["Manage subscriptions and billing", "/billing"]] },
  { title: "Groups & Shared Inboxes", href: "/groups", links: [["Manage groups", "/groups"], ["Manage shared inboxes", "/shared-inboxes"]] },
  { title: "Domains & Compliance", href: "/domains", links: [["Verify DNS records", "/domains"], ["Open compliance", "/domains?tab=compliance"]] },
  { title: "Security & Alerts", href: "/domains?tab=compliance", links: [["Review quarantine", "/domains?tab=compliance"], ["Configure mailbox MFA", "/configuration"]] },
  { title: "Team & Configuration", href: "/invite", links: [["Invite an admin", "/invite"], ["Configure mail routing", "/configuration"]] },
] as const

type Overview = {
  accountId: string
  users?: { active: number; suspended: number }
  groups?: number
  billing?: { daily: string; monthly: string }
}

export default function HomePage() {
  const { user } = useUser()
  const { activeOrg, activeOrgId, loading } = useActiveOrg()
  const [overview, setOverview] = useState<Overview>()
  useEffect(() => {
    if (!user || !activeOrgId) return
    let current = true
    async function load() {
      const token = await user!.getIdToken()
      const [users, groups, mail] = await Promise.allSettled([
        listMailUsers(token, activeOrgId),
        listMailGroups(token, activeOrgId),
        getMailServiceState(token, activeOrgId),
      ])
      if (!current) return
      const mailUsers = users.status === "fulfilled" && "data" in users.value ? users.value.data : undefined
      const mailGroups = groups.status === "fulfilled" && "data" in groups.value ? groups.value.data : undefined
      const state = mail.status === "fulfilled" && "data" in mail.value ? mail.value.data : undefined
      setOverview({
        accountId: activeOrgId,
        users: mailUsers && {
          active: mailUsers.filter(account => account.status === "active").length,
          suspended: mailUsers.filter(account => account.status === "suspended").length,
        },
        groups: mailGroups?.length,
        billing: state && {
          daily: `${state.dailySentCount.toLocaleString()} / ${state.dailyOutboundLimit.toLocaleString()}`,
          monthly: `${state.monthlySentCount.toLocaleString()} / ${state.monthlyOutboundLimit.toLocaleString()}`,
        },
      })
    }
    void load().catch(() => {})
    return () => { current = false }
  }, [user, activeOrgId])

  const data = overview?.accountId === activeOrgId ? overview : undefined
  return (
    <DashboardShell>
      <div className="space-y-6" aria-busy={loading}>
        <PageHeader title={activeOrg?.name ?? "RevletMail Admin Center"} description="Manage your RevletMail workspace." />
        {!loading && !activeOrg && (
          <div className="rounded-xl border border-border bg-card p-5 text-sm">
            <Link href="/signup" className="font-semibold underline underline-offset-4">Set up your workspace</Link>
          </div>
        )}
        {activeOrg && !activeOrg.mailServiceActive && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-muted/50 px-5 py-4 text-sm">
            <p>Finish setting up mail for <span className="font-mono">{activeOrg.domain}</span>.</p>
            <Link href="/domains" className="font-semibold underline underline-offset-4">Verify domain</Link>
          </div>
        )}
        {activeOrg && <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {cards.map(({ title, href, links }) => (
            <section key={title} className="rounded-xl border border-border bg-card p-5">
              <h2 className="font-semibold tracking-tight"><Link href={href} className="hover:underline">{title}</Link></h2>
              {title === "Email Accounts" && data?.users && <p className="mt-2 text-sm text-muted-foreground">{data.users.active} active · {data.users.suspended} suspended</p>}
              {title === "Groups & Shared Inboxes" && data?.groups !== undefined && <p className="mt-2 text-sm text-muted-foreground">{data.groups} groups</p>}
              {title === "Billing" && data?.billing && (
                <dl className="mt-3 space-y-1 text-sm text-muted-foreground">
                  <div className="flex justify-between gap-2"><dt>Last 24 hours</dt><dd className="font-mono">{data.billing.daily}</dd></div>
                  <div className="flex justify-between gap-2"><dt>This month</dt><dd className="font-mono">{data.billing.monthly}</dd></div>
                </dl>
              )}
              {title === "Domains & Compliance" && activeOrg && <p className="mt-2 break-all font-mono text-sm text-muted-foreground">{activeOrg.domain}</p>}
              <ul className="mt-4 space-y-2 text-sm">
                {links.map(([label, path]) => <li key={label}><Link href={path} className="text-muted-foreground hover:text-foreground hover:underline">{label}</Link></li>)}
              </ul>
            </section>
          ))}
        </div>}
      </div>
    </DashboardShell>
  )
}

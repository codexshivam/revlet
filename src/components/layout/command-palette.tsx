"use client"

import * as React from "react"
import { useRouter } from "next/navigation"
import { LifeBuoy } from "lucide-react"
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { adminNavigation } from "@/components/layout/admin-navigation"
import { listAccountDomains, listMailGroups, listMailUsers } from "@/app/actions/email-service"
import { getGovernanceOverview } from "@/app/actions/email-governance"
import { listTeamManagementData } from "@/app/actions/team"
import { useUser } from "@/firebase"
import { useActiveOrg } from "@/hooks/use-active-org"

type SearchEntry = { id: string; title: string; detail: string; href: string; aliases?: string[] }

function searchPath(path: string, search: string) {
  return `${path}?q=${encodeURIComponent(search)}`
}

export function CommandPalette() {
  const [open, setOpen] = React.useState(false)
  const router = useRouter()
  const { user } = useUser()
  const { activeOrgId } = useActiveOrg()
  const [query, setQuery] = React.useState("")
  const [search, setSearch] = React.useState<{ accountId: string; entries: SearchEntry[] }>()
  const [isLoadingSearch, setIsLoadingSearch] = React.useState(false)

  const queryReady = query.trim().length >= 2
  React.useEffect(() => {
    if (!open || !user || !activeOrgId || !queryReady || search?.accountId === activeOrgId) return
    let current = true
    setIsLoadingSearch(true)
    void user.getIdToken().then(async token => {
      const [users, groups, domains, governance, team] = await Promise.allSettled([
        listMailUsers(token, activeOrgId), listMailGroups(token, activeOrgId), listAccountDomains(token, activeOrgId),
        getGovernanceOverview(token, activeOrgId), listTeamManagementData(token),
      ])
      if (!current) return
      const entries: SearchEntry[] = []
      if (users.status === "fulfilled" && "data" in users.value) {
        for (const row of users.value.data ?? []) {
          const path = row.status === "deleted" ? "/deleted" : row.status === "active" ? "/accounts" : "/suspended"
          entries.push({ id: `user-${row.id}`, title: row.displayName || row.primaryEmail, detail: row.primaryEmail,
            aliases: row.aliases, href: searchPath(path, row.primaryEmail) })
        }
      }
      if (groups.status === "fulfilled" && "data" in groups.value) {
        for (const row of groups.value.data ?? []) entries.push({
          id: `group-${row.id}`, title: row.name, detail: row.groupEmail, aliases: row.aliases, href: searchPath("/groups", row.groupEmail),
        })
      }
      if (domains.status === "fulfilled" && domains.value.success) {
        for (const row of domains.value.data) entries.push({ id: `domain-${row.domain}`, title: row.domain, detail: "Domain", href: "/domains" })
      }
      if (governance.status === "fulfilled" && "data" in governance.value && governance.value.data) {
        for (const row of governance.value.data.sharedMailboxes) entries.push({
          id: `shared-${row.id}`, title: row.displayName, detail: row.email, aliases: row.aliases, href: searchPath("/shared-inboxes", row.email),
        })
      }
      if (team.status === "fulfilled" && team.value.data) {
        for (const row of team.value.data.members) {
          if (!(row.organizationIds ?? [row.organizationId]).includes(activeOrgId)) continue
          entries.push({ id: `admin-${row.id}`, title: row.email, detail: "Admin", href: searchPath("/invite", row.email) })
        }
      }
      setSearch({ accountId: activeOrgId, entries })
    }).catch(() => {}).finally(() => { if (current) setIsLoadingSearch(false) })
    return () => { current = false }
  }, [open, queryReady, user, activeOrgId, search?.accountId])

  const onOpenChange = React.useCallback((value: boolean) => {
    setOpen(value)
    if (!value) {
      setQuery("")
      setSearch(undefined)
      setIsLoadingSearch(false)
    }
  }, [])

  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        // Avoid stacking CommandPalette over another open modal dialog
        const hasOtherOpenDialog =
          !open &&
          Boolean(
            document.querySelector(
              '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]'
            )
          )
        if (hasOtherOpenDialog) return
        e.preventDefault()
        onOpenChange(!open)
      }
    }
    const onOpenEvent = () => setOpen(true)

    window.addEventListener("keydown", onKeyDown)
    window.addEventListener("revlet:open-command-palette", onOpenEvent)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("revlet:open-command-palette", onOpenEvent)
    }
  }, [open, onOpenChange])

  const navigate = (href: string) => {
    onOpenChange(false)
    router.push(href)
  }

  return (
    <CommandDialog open={open} onOpenChange={onOpenChange}>
      <CommandInput value={query} onValueChange={setQuery} placeholder="Search mail, domains, admins, and settings…" />
      <CommandList className="max-h-[360px]">
        <CommandEmpty>{isLoadingSearch ? "Searching workspace…" : "No matching results."}</CommandEmpty>
        {search?.accountId === activeOrgId && query.trim().length >= 2 && (
          <CommandGroup heading="Workspace results">
            {search.entries.map(entry => (
              <CommandItem key={entry.id} value={`${entry.title} ${entry.detail}`} keywords={entry.aliases} onSelect={() => navigate(entry.href)}>
                <span className="truncate font-medium">{entry.title}</span>
                {entry.detail !== entry.title && <span className="ml-2 truncate text-xs text-muted-foreground">{entry.detail}</span>}
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        <CommandGroup heading="Admin Center">
          {adminNavigation.map(({ href, title, icon: Icon }) => (
            <CommandItem key={href} value={title} onSelect={() => navigate(href)}>
              <Icon className="mr-2 size-4" aria-hidden="true" />
              {title}
            </CommandItem>
          ))}
          <CommandItem value="Support" onSelect={() => navigate("/support")}>
            <LifeBuoy className="mr-2 size-4" aria-hidden="true" /> Support
          </CommandItem>
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  )
}

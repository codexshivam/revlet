"use client"

import { useCallback, useMemo, useState } from "react"
import { toast } from "@/hooks/use-toast"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { createSharedMailbox, updateSharedMailboxDelegates, deleteSharedMailbox, type SharedMailboxRecord, type SharedMailboxDelegate } from "@/app/actions/email-governance"
import { Inbox, Plus, Trash2, Search } from "lucide-react"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import type { GovernanceSectionProps } from "./section-props"

const sharedAccessLabels: Record<SharedMailboxDelegate["accessLevel"], string> = {
  FULL_ACCESS: "Read and send",
  SEND_AS: "Send only",
  READ_ONLY: "Read only",
}

interface SharedMailboxSectionProps extends GovernanceSectionProps {
  domain: string
  sharedMailboxes: SharedMailboxRecord[]
  domainUsers: Array<{ email: string; displayName: string }>
}

export function SharedMailboxSection({ visible, user, orgId, domain, sharedMailboxes, domainUsers, runWithStepUp, busy }: SharedMailboxSectionProps) {
  // Shared Mailbox modal & search state
  const [isAddSharedOpen, setIsAddSharedOpen] = useState(false)
  const [sharedSearchQuery, setSharedSearchQuery] = useState("")
  const [smDisplayName, setSmDisplayName] = useState("")
  const [smLocalPart, setSmLocalPart] = useState("")
  const [smDelegateEmail, setSmDelegateEmail] = useState("")
  const [smDelegateAccess, setSmDelegateAccess] = useState<"FULL_ACCESS" | "SEND_AS" | "READ_ONLY">("FULL_ACCESS")
  const [deletingSharedMailbox, setDeletingSharedMailbox] = useState<SharedMailboxRecord | null>(null)
  const [editingSharedMailbox, setEditingSharedMailbox] = useState<SharedMailboxRecord | null>(null)
  const [editingDelegates, setEditingDelegates] = useState<SharedMailboxDelegate[]>([])
  const [newDelegateEmail, setNewDelegateEmail] = useState("")
  const [newDelegateAccess, setNewDelegateAccess] = useState<"FULL_ACCESS" | "SEND_AS" | "READ_ONLY">("FULL_ACCESS")
  const [showNewDelegateSuggestions, setShowNewDelegateSuggestions] = useState(false)
  const [showSmDelegateSuggestions, setShowSmDelegateSuggestions] = useState(false)

  const activeDomainUserSet = useMemo(() => new Set(domainUsers.map((user) => user.email.toLowerCase())), [domainUsers])
  const getDelegateValidationError = useCallback((rawEmail: string, selfEmail?: string) => {
    const clean = rawEmail.trim().toLowerCase()
    if (!clean) return null
    if (!clean.includes("@")) return "Enter a valid email address."
    if (domain && !clean.endsWith(`@${domain.toLowerCase()}`)) {
      return `Must belong to @${domain}.`
    }
    if (selfEmail && clean === selfEmail.toLowerCase()) {
      return "Shared mailbox cannot be its own delegate."
    }
    if (domainUsers.length > 0 && !activeDomainUserSet.has(clean)) {
      return `No active user found with this email in @${domain || "your domain"}.`
    }
    return null
  }, [activeDomainUserSet, domain, domainUsers.length])
  const filterDomainUserSuggestions = useCallback((query: string, excludedEmails: string[] = []) => {
    const q = query.trim().toLowerCase()
    const excluded = new Set(excludedEmails.map((e) => e.toLowerCase()))
    return domainUsers
      .filter((u) => !excluded.has(u.email.toLowerCase()))
      .filter(
        (u) =>
          !q ||
          u.email.toLowerCase().includes(q) ||
          u.displayName.toLowerCase().includes(q)
      )
      .slice(0, 6)
  }, [domainUsers])

  const filteredSharedMailboxes = sharedMailboxes.filter((sm) => {
    const q = sharedSearchQuery.trim().toLowerCase()
    if (!q) return true
    return (
      sm.displayName.toLowerCase().includes(q) ||
      sm.email.toLowerCase().includes(q) ||
      sm.delegates.some((d) => d.email.toLowerCase().includes(q))
    )
  })

  const openCreateInbox = () => {
    setSmDisplayName("")
    setSmLocalPart("")
    setSmDelegateEmail("")
    setSmDelegateAccess("FULL_ACCESS")
    setIsAddSharedOpen(true)
  }
  if (!visible) return null

  return (
    <>
      <section className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex flex-col gap-4 border-b border-border p-5 lg:flex-row lg:items-center lg:justify-between sm:p-6">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <h2 className="text-base font-semibold tracking-tight text-foreground">
                Shared inboxes
              </h2>
              <span className="inline-flex items-center rounded-full border border-border bg-muted/60 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
                {sharedMailboxes.length}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              Give people access to one team inbox, such as support@ or billing@.
            </p>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center shrink-0">
            <div className="relative w-full sm:w-64">
              <Search
                className="w-4 h-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2"
                strokeWidth={1.5}
              />
              <Input
                value={sharedSearchQuery}
                onChange={(e) => setSharedSearchQuery(e.target.value)}
                aria-label="Search shared inboxes"
                placeholder="Search shared inboxes..."
                className="h-9 pl-9 border-border bg-card rounded-lg text-xs"
              />
            </div>
            <Button size="sm" onClick={openCreateInbox} className="h-9 w-full sm:w-auto">
              <Plus className="w-4 h-4 mr-1.5" strokeWidth={1.5} />
              Add shared inbox
            </Button>
          </div>
        </div>

        {filteredSharedMailboxes.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-5 py-16 text-center sm:px-6">
            <div className="mb-3 flex size-11 items-center justify-center rounded-full border border-border bg-muted/50 text-muted-foreground">
              <Inbox className="size-5" aria-hidden="true" />
            </div>
            <p className="text-sm font-semibold text-foreground">
              {sharedMailboxes.length === 0 ? "No shared inboxes yet" : "No matching shared inboxes"}
            </p>
            <p className="mt-1 max-w-md text-xs text-muted-foreground">
              {sharedMailboxes.length === 0
                ? "Create a shared inbox your team can read and reply from together."
                : "Try a different name, address, or team member."}
            </p>
            {sharedMailboxes.length === 0 && (
              <div className="pt-4">
                <Button size="sm" onClick={openCreateInbox} className="h-9">
                  <Plus className="w-4 h-4 mr-1.5" strokeWidth={1.5} />
                  Add shared inbox
                </Button>
              </div>
            )}
          </div>
        ) : (
          <>
            {/* Desktop Table View */}
            <div className="hidden md:block overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="pl-6">Inbox Name</TableHead>
                    <TableHead>Email Address</TableHead>
                    <TableHead>Members</TableHead>
                    <TableHead className="text-right pr-6">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredSharedMailboxes.map((mailbox) => (
                    <TableRow key={mailbox.id}>
                      <TableCell className="pl-6">
                        <span className="text-xs font-semibold text-foreground">{mailbox.displayName}</span>
                      </TableCell>
                      <TableCell className="font-mono text-xs text-foreground">{mailbox.email}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        <div className="flex flex-col">
                          <span className="font-mono tabular-nums text-foreground">
                            {mailbox.delegates.length}{" "}
                            {mailbox.delegates.length === 1 ? "member" : "members"}
                          </span>
                          {mailbox.delegates.length === 1 && (
                            <span className="text-[11px] text-muted-foreground truncate max-w-[260px]">
                              {mailbox.delegates[0].email} · {sharedAccessLabels[mailbox.delegates[0].accessLevel]}
                            </span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="text-right pr-6">
                        <div className="inline-flex items-center gap-1.5">
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-8 px-3 text-xs"
                            onClick={() => {
                              setEditingSharedMailbox(mailbox)
                              setEditingDelegates([...mailbox.delegates])
                              setNewDelegateEmail("")
                              setNewDelegateAccess("FULL_ACCESS")
                            }}
                          >
                            Manage access
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            className="size-8 text-muted-foreground hover:text-destructive"
                            aria-label={`Delete ${mailbox.email}`}
                            onClick={() => setDeletingSharedMailbox(mailbox)}
                          >
                            <Trash2 className="size-4" aria-hidden="true" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            {/* Mobile Card List */}
            <ul className="divide-y divide-border md:hidden">
              {filteredSharedMailboxes.map((mailbox) => (
                <li key={mailbox.id} className="p-4 space-y-3">
                  <div className="min-w-0">
                    <p className="break-words text-sm font-semibold text-foreground">{mailbox.displayName}</p>
                    <p className="break-all font-mono text-xs text-muted-foreground mt-0.5">{mailbox.email}</p>
                  </div>
                  <div className="min-w-0 text-xs text-muted-foreground">
                    <p className="font-mono tabular-nums">
                      {mailbox.delegates.length
                        ? `${mailbox.delegates.length} ${mailbox.delegates.length === 1 ? "person has" : "people have"} access`
                        : "No one has access yet"}
                    </p>
                    {mailbox.delegates.length === 1 && (
                      <p className="break-all text-[11px] mt-0.5">
                        {mailbox.delegates[0].email} · {sharedAccessLabels[mailbox.delegates[0].accessLevel]}
                      </p>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-9 flex-1 text-xs"
                      onClick={() => {
                        setEditingSharedMailbox(mailbox)
                        setEditingDelegates([...mailbox.delegates])
                        setNewDelegateEmail("")
                        setNewDelegateAccess("FULL_ACCESS")
                      }}
                    >
                      Manage access
                    </Button>
                    <Button
                      variant="outline"
                      size="icon-sm"
                      className="size-9 text-destructive border-destructive/30 hover:bg-destructive/10"
                      aria-label={`Delete ${mailbox.email}`}
                      onClick={() => setDeletingSharedMailbox(mailbox)}
                    >
                      <Trash2 className="size-4" aria-hidden="true" />
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <AlertDialog open={Boolean(deletingSharedMailbox)} onOpenChange={(open) => { if (!open) setDeletingSharedMailbox(null) }}>
        <AlertDialogContent className="max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle>Delete shared inbox?</AlertDialogTitle>
            <AlertDialogDescription>
              People will lose access to <span className="break-all font-medium">{deletingSharedMailbox?.email}</span>. Delete this inbox only if your team no longer needs it.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="min-h-control-lg">Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="min-h-control-lg bg-destructive text-white hover:bg-destructive/90"
              disabled={busy}
              onClick={() => {
                const mailbox = deletingSharedMailbox
                if (!mailbox || !user) return
                void runWithStepUp(`Delete shared inbox ${mailbox.email}`, async (token) => {
                  const idToken = await user.getIdToken()
                  return deleteSharedMailbox(idToken, orgId, mailbox.id, token)
                })
              }}
            >
              Delete inbox
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={isAddSharedOpen} onOpenChange={setIsAddSharedOpen}>
        <DialogContent className="max-h-[calc(100dvh_-_2rem)] w-[calc(100%_-_2rem)] overflow-y-auto rounded-xl bg-card sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-base font-semibold text-foreground">
              Add shared inbox
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              Choose an address and give the first person permission to use the inbox.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 py-2">
            <div>
              <Label htmlFor="shared-inbox-name" className="text-sm">Inbox name</Label>
              <Input
                id="shared-inbox-name"
                value={smDisplayName}
                onChange={(e) => setSmDisplayName(e.target.value)}
                placeholder="Support Desk"
                className="mt-1 min-h-control-lg"
              />
            </div>
            <div>
              <Label htmlFor="shared-inbox-address" className="text-xs font-medium text-foreground">Email address</Label>
              <div className="mt-1.5 flex items-center overflow-hidden rounded-lg border border-input bg-card focus-within:ring-2 focus-within:ring-ring">
                <Input
                  id="shared-inbox-address"
                  value={smLocalPart}
                  onChange={(e) => setSmLocalPart(e.target.value)}
                  placeholder="support"
                  className="h-control border-0 bg-transparent shadow-none focus-visible:ring-0 focus-visible:ring-offset-0"
                />
                <span className="shrink-0 border-l border-border bg-muted/60 px-3 py-2.5 font-mono text-xs text-muted-foreground">
                  @{domain || "example.com"}
                </span>
              </div>
            </div>
            <div className="relative">
              <Label htmlFor="shared-inbox-person" className="text-sm">First person with access</Label>
              <Input
                id="shared-inbox-person"
                value={smDelegateEmail}
                onFocus={() => setShowSmDelegateSuggestions(true)}
                onBlur={() => setTimeout(() => setShowSmDelegateSuggestions(false), 150)}
                onChange={(e) => {
                  setSmDelegateEmail(e.target.value)
                  setShowSmDelegateSuggestions(true)
                }}
                placeholder={`Search user in @${domain || "domain.com"}...`}
                className="mt-1 min-h-control-lg"
              />
              {showSmDelegateSuggestions && (() => {
                const smEmail = smLocalPart.trim() && domain ? `${smLocalPart.trim().toLowerCase()}@${domain.toLowerCase()}` : ""
                const suggestions = filterDomainUserSuggestions(smDelegateEmail, smEmail ? [smEmail] : [])
                if (suggestions.length === 0) return null
                return (
                  <div className="absolute left-0 right-0 top-full mt-1 z-50 bg-card border border-border rounded-lg shadow-lg max-h-44 overflow-y-auto divide-y divide-border">
                    {suggestions.map((u) => (
                      <button
                        key={u.email}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault()
                          setSmDelegateEmail(u.email)
                          setShowSmDelegateSuggestions(false)
                        }}
                        className="w-full px-3 py-2 text-left hover:bg-background flex items-center justify-between gap-2"
                      >
                        <span className="text-xs font-medium text-foreground truncate">{u.displayName}</span>
                        <span className="text-[11px] font-mono text-muted-foreground truncate">{u.email}</span>
                      </button>
                    ))}
                  </div>
                )
              })()}
              {smDelegateEmail.trim() && getDelegateValidationError(smDelegateEmail) && (
                <p className="text-[11px] text-rose-600 dark:text-rose-400 mt-1">
                  {getDelegateValidationError(smDelegateEmail)}
                </p>
              )}
            </div>
            <div>
              <Label htmlFor="shared-inbox-access" className="text-sm">What can they do?</Label>
              <Select value={smDelegateAccess} onValueChange={(v) => setSmDelegateAccess(v as SharedMailboxDelegate["accessLevel"])}>
                <SelectTrigger id="shared-inbox-access" className="mt-1 min-h-control-lg">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="FULL_ACCESS">Read and send</SelectItem>
                  <SelectItem value="SEND_AS">Send only</SelectItem>
                  <SelectItem value="READ_ONLY">Read only</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setIsAddSharedOpen(false)}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={
                busy ||
                !user ||
                !smDisplayName.trim() ||
                !smLocalPart.trim() ||
                Boolean(smDelegateEmail.trim() && getDelegateValidationError(smDelegateEmail))
              }
              onClick={() => {
                if (!user) return
                void runWithStepUp("Create shared inbox", async (tok) => {
                  const idToken = await user.getIdToken()
                  const res = await createSharedMailbox(
                    idToken,
                    orgId,
                    {
                      displayName: smDisplayName,
                      localPart: smLocalPart,
                      delegates: smDelegateEmail.trim()
                        ? [{ email: smDelegateEmail.trim(), accessLevel: smDelegateAccess }]
                        : [],
                    },
                    tok
                  )
                  if (res.success) {
                    setSmDisplayName("")
                    setSmLocalPart("")
                    setSmDelegateEmail("")
                    setIsAddSharedOpen(false)
                    toast({ title: "Shared Mailbox Created" })
                  }
                  return res
                })
              }}
              className="bg-primary hover:bg-primary/95 !text-primary-foreground"
            >
              Create shared inbox
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(editingSharedMailbox)}
        onOpenChange={(open) => {
          if (!open) {
            setEditingSharedMailbox(null)
            setNewDelegateEmail("")
            setShowNewDelegateSuggestions(false)
          }
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="text-base">Manage shared inbox access</DialogTitle>
            <DialogDescription className="text-xs">
              Add or remove team delegates for{" "}
              <span className="font-mono font-medium text-foreground">
                {editingSharedMailbox?.email}
              </span>
              .
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label className="text-xs font-medium">Add delegate</Label>
              <div className="flex flex-col sm:flex-row gap-2">
                <div className="relative flex-1">
                  <Input
                    value={newDelegateEmail}
                    onFocus={() => setShowNewDelegateSuggestions(true)}
                    onBlur={() => setTimeout(() => setShowNewDelegateSuggestions(false), 150)}
                    onChange={(e) => {
                      setNewDelegateEmail(e.target.value)
                      setShowNewDelegateSuggestions(true)
                    }}
                    placeholder={`teammate@${domain || "example.com"}`}
                    className="h-control"
                  />
                  {showNewDelegateSuggestions &&
                    filterDomainUserSuggestions(
                      newDelegateEmail,
                      [
                        ...(editingSharedMailbox ? [editingSharedMailbox.email] : []),
                        ...editingDelegates.map((d) => d.email),
                      ]
                    ).length > 0 && (
                      <div className="absolute z-20 mt-1 w-full rounded-md border border-border bg-card shadow-md py-1 max-h-40 overflow-auto">
                        {filterDomainUserSuggestions(
                          newDelegateEmail,
                          [
                            ...(editingSharedMailbox ? [editingSharedMailbox.email] : []),
                            ...editingDelegates.map((d) => d.email),
                          ]
                        ).map((u) => (
                          <button
                            key={u.email}
                            type="button"
                            onMouseDown={(e) => {
                              e.preventDefault()
                              setNewDelegateEmail(u.email)
                              setShowNewDelegateSuggestions(false)
                            }}
                            className="w-full text-left px-3 py-1.5 text-xs hover:bg-background flex items-center justify-between gap-2"
                          >
                            <span className="font-medium text-foreground truncate">{u.displayName}</span>
                            <span className="font-mono text-[11px] text-muted-foreground truncate">{u.email}</span>
                          </button>
                        ))}
                      </div>
                    )}
                </div>
                <Select
                  value={newDelegateAccess}
                  onValueChange={(v) => setNewDelegateAccess(v as SharedMailboxDelegate["accessLevel"])}
                >
                  <SelectTrigger className="h-control w-full sm:w-36">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="FULL_ACCESS">Full access</SelectItem>
                    <SelectItem value="SEND_AS">Send as</SelectItem>
                    <SelectItem value="READ_ONLY">Read only</SelectItem>
                  </SelectContent>
                </Select>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-control shrink-0"
                  disabled={
                    !newDelegateEmail.trim() ||
                    Boolean(
                      getDelegateValidationError(
                        newDelegateEmail,
                        editingSharedMailbox?.email
                      )
                    )
                  }
                  onClick={() => {
                    const clean = newDelegateEmail.trim().toLowerCase()
                    if (!clean) return
                    setEditingDelegates((prev) => {
                      const filtered = prev.filter((d) => d.email.toLowerCase() !== clean)
                      return [...filtered, { email: clean, accessLevel: newDelegateAccess }]
                    })
                    setNewDelegateEmail("")
                  }}
                >
                  Add
                </Button>
              </div>
              {newDelegateEmail.trim() &&
                getDelegateValidationError(newDelegateEmail, editingSharedMailbox?.email) && (
                  <p className="text-[11px] text-red-600 dark:text-red-400">
                    {getDelegateValidationError(newDelegateEmail, editingSharedMailbox?.email)}
                  </p>
                )}
            </div>

            <div className="space-y-2">
              <Label className="text-xs font-medium">
                Current delegates ({editingDelegates.length})
              </Label>
              {editingDelegates.length === 0 ? (
                <p className="text-xs text-muted-foreground rounded-md border border-dashed p-3 text-center">
                  No delegates assigned. Inbound mail will not route to any team member until you add at least one delegate.
                </p>
              ) : (
                <div className="space-y-1.5 max-h-52 overflow-y-auto pr-1">
                  {editingDelegates.map((del) => (
                    <div
                      key={del.email}
                      className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-xs"
                    >
                      <span className="font-mono text-foreground truncate">{del.email}</span>
                      <div className="flex items-center gap-2 shrink-0">
                        <Select
                          value={del.accessLevel}
                          onValueChange={(v) =>
                            setEditingDelegates((prev) =>
                              prev.map((item) =>
                                item.email === del.email
                                  ? { ...item, accessLevel: v as SharedMailboxDelegate["accessLevel"] }
                                  : item
                              )
                            )
                          }
                        >
                          <SelectTrigger className="h-7 w-28 text-[11px]">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="FULL_ACCESS">Full access</SelectItem>
                            <SelectItem value="SEND_AS">Send as</SelectItem>
                            <SelectItem value="READ_ONLY">Read only</SelectItem>
                          </SelectContent>
                        </Select>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-red-600 dark:text-red-400 hover:text-red-700 dark:hover:text-red-300"
                          onClick={() =>
                            setEditingDelegates((prev) =>
                              prev.filter((item) => item.email !== del.email)
                            )
                          }
                        >
                          Remove
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setEditingSharedMailbox(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy || !user || !editingSharedMailbox}
              onClick={() => {
                if (!user || !editingSharedMailbox) return
                const targetMailbox = editingSharedMailbox
                void runWithStepUp(
                  `Update shared inbox delegates (${targetMailbox.email})`,
                  async (tok) => {
                    const idToken = await user.getIdToken()
                    const res = await updateSharedMailboxDelegates(
                      idToken,
                      orgId,
                      targetMailbox.id,
                      editingDelegates,
                      tok
                    )
                    if (res.success) {
                      setEditingSharedMailbox(null)
                      toast({ title: "Shared inbox access updated" })
                    }
                    return res
                  }
                )
              }}
              className="bg-primary hover:bg-primary/95 !text-primary-foreground"
            >
              Save delegates
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

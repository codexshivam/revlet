"use client"

import { useCallback, useMemo, useState } from "react"
import { toast } from "@/hooks/use-toast"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { createSharedMailbox, updateSharedMailboxDelegates, deleteSharedMailbox, type SharedMailboxRecord, type SharedMailboxDelegate } from "@/app/actions/email-governance"
import { Plus, Trash2, Search, Users } from "lucide-react"
import type { GovernanceSectionProps } from "./section-props"

const sharedAccessLabels: Record<SharedMailboxDelegate["accessLevel"], string> = {
  FULL_ACCESS: "Read and send",
  SEND_AS: "Send only",
  READ_ONLY: "Read only",
}

function getInitials(name: string, email: string): string {
  const parts = (name || email).trim().split(/\s+/).filter(Boolean)
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase()
  return (parts[0] || "S").slice(0, 2).toUpperCase()
}

interface SharedMailboxSectionProps extends GovernanceSectionProps {
  domain: string
  sharedMailboxes: SharedMailboxRecord[]
  domainUsers: Array<{ email: string; displayName: string }>
}

export function SharedMailboxSection({ visible, user, orgId, domain, sharedMailboxes, domainUsers, runWithStepUp, busy }: SharedMailboxSectionProps) {
  const [isAddSharedOpen, setIsAddSharedOpen] = useState(false)
  const [sharedSearchQuery, setSharedSearchQuery] = useState("")
  const [smDisplayName, setSmDisplayName] = useState("")
  const [smLocalPart, setSmLocalPart] = useState("")
  const [smDelegateEmail, setSmDelegateEmail] = useState("")
  const [smDelegateAccess, setSmDelegateAccess] = useState<SharedMailboxDelegate["accessLevel"]>("FULL_ACCESS")
  const [deletingSharedMailbox, setDeletingSharedMailbox] = useState<SharedMailboxRecord | null>(null)
  const [editingSharedMailbox, setEditingSharedMailbox] = useState<SharedMailboxRecord | null>(null)
  const [editingDelegates, setEditingDelegates] = useState<SharedMailboxDelegate[]>([])
  const [newDelegateEmail, setNewDelegateEmail] = useState("")
  const [newDelegateAccess, setNewDelegateAccess] = useState<SharedMailboxDelegate["accessLevel"]>("FULL_ACCESS")
  const [showNewDelegateSuggestions, setShowNewDelegateSuggestions] = useState(false)
  const [showSmDelegateSuggestions, setShowSmDelegateSuggestions] = useState(false)

  const activeDomainUserSet = useMemo(() => new Set(domainUsers.map((u) => u.email.toLowerCase())), [domainUsers])
  const getDelegateValidationError = useCallback((rawEmail: string, selfEmail?: string) => {
    const clean = rawEmail.trim().toLowerCase()
    if (!clean) return null
    if (!clean.includes("@")) return "Enter a valid email address."
    if (domain && !clean.endsWith(`@${domain.toLowerCase()}`)) {
      return `Must belong to @${domain}.`
    }
    if (selfEmail && clean === selfEmail.toLowerCase()) {
      return "A shared inbox cannot be added as its own member."
    }
    if (domainUsers.length > 0 && !activeDomainUserSet.has(clean)) {
      return `No active account found with this email in @${domain || "your domain"}.`
    }
    return null
  }, [activeDomainUserSet, domain, domainUsers.length])

  const filterDomainUserSuggestions = useCallback((query: string, excludedEmails: string[] = []) => {
    const q = query.trim().toLowerCase()
    const excluded = new Set(excludedEmails.map((e) => e.toLowerCase()))
    return domainUsers
      .filter((u) => !excluded.has(u.email.toLowerCase()))
      .filter((u) => !q || u.email.toLowerCase().includes(q) || u.displayName.toLowerCase().includes(q))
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

  const openManageAccess = (mailbox: SharedMailboxRecord) => {
    setEditingSharedMailbox(mailbox)
    setEditingDelegates([...mailbox.delegates])
    setNewDelegateEmail("")
    setNewDelegateAccess("FULL_ACCESS")
    setShowNewDelegateSuggestions(false)
  }

  if (!visible) return null

  return (
    <>
      <div className="rounded-xl border border-border/80 bg-card overflow-hidden">
        {/* Header — matches Users & Alias */}
        <div className="flex flex-wrap items-start justify-between gap-3 p-4 sm:p-5">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-foreground">Shared Inboxes</h2>
            <p className="text-sm text-muted-foreground">
              Let your team read and reply from one shared address, like support@ or billing@.
            </p>
          </div>
          <Button className="min-h-control-lg w-full sm:w-auto" onClick={openCreateInbox}>
            <Plus className="mr-2 size-4" aria-hidden="true" />
            Add shared inbox
          </Button>
        </div>

        {/* Toolbar — matches Users & Alias */}
        <div className="p-4 border-y border-border/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-background/40">
          <div className="relative flex-1 sm:max-w-xs">
            <Search
              className="w-4 h-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2"
              strokeWidth={1.5}
            />
            <Input
              value={sharedSearchQuery}
              onChange={(e) => setSharedSearchQuery(e.target.value)}
              aria-label="Search shared inboxes"
              placeholder="Search inboxes or members"
              className="min-h-control-lg pl-9 border-border bg-card rounded-lg"
            />
          </div>
          <p className="text-xs text-muted-foreground tabular-nums">
            {filteredSharedMailboxes.length}{" "}
            {filteredSharedMailboxes.length === 1 ? "shared inbox" : "shared inboxes"}
            {sharedSearchQuery.trim() && ` of ${sharedMailboxes.length}`}
          </p>
        </div>

        {/* Table / Empty state — matches Users & Alias */}
        {filteredSharedMailboxes.length === 0 ? (
          <div className="py-16 px-4 text-center space-y-2">
            <p className="text-sm font-medium text-foreground">
              {sharedMailboxes.length === 0 ? "No shared inboxes yet" : "No matching shared inboxes"}
            </p>
            <p className="text-xs text-muted-foreground max-w-sm mx-auto">
              {sharedMailboxes.length === 0
                ? "Create a shared address so teammates can manage emails together without sharing a password."
                : "Try a different inbox name, address, or team member."}
            </p>
            {sharedMailboxes.length === 0 && (
              <div className="pt-2">
                <Button
                  size="sm"
                  onClick={openCreateInbox}
                  className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium min-h-control-lg px-4 rounded-lg"
                >
                  <Plus className="w-4 h-4 mr-1.5" strokeWidth={1.5} />
                  Add shared inbox
                </Button>
              </div>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="bg-card hover:bg-card border-b border-border/80">
                  <TableHead className="text-xs font-medium py-3 pl-5 text-muted-foreground">
                    Inbox name
                  </TableHead>
                  <TableHead className="text-xs font-medium py-3 text-muted-foreground">
                    Email address
                  </TableHead>
                  <TableHead className="text-xs font-medium py-3 text-muted-foreground">
                    Team access
                  </TableHead>
                  <TableHead className="text-xs font-medium py-3 text-right pr-5 text-muted-foreground">
                    Actions
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredSharedMailboxes.map((mailbox) => (
                  <TableRow key={mailbox.id} className="border-b border-border last:border-0 hover:bg-background/60">
                    <TableCell className="pl-5 py-3.5">
                      <div className="flex items-center gap-3 min-w-0">
                        <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold text-foreground">
                          {getInitials(mailbox.displayName, mailbox.email)}
                        </span>
                        <span className="text-sm font-medium text-foreground truncate">
                          {mailbox.displayName}
                        </span>
                      </div>
                    </TableCell>
                    <TableCell className="py-3.5">
                      <span className="text-sm font-mono text-muted-foreground break-all">
                        {mailbox.email}
                      </span>
                    </TableCell>
                    <TableCell className="py-3.5">
                      {mailbox.delegates.length === 0 ? (
                        <span className="text-xs text-muted-foreground">No members yet</span>
                      ) : (
                        <div className="space-y-0.5">
                          <div className="inline-flex items-center gap-1.5 text-sm text-foreground">
                            <Users className="h-3.5 w-3.5 text-muted-foreground shrink-0" strokeWidth={1.5} />
                            <span>
                              {mailbox.delegates.length}{" "}
                              {mailbox.delegates.length === 1 ? "person" : "people"}
                            </span>
                          </div>
                          <p className="text-xs text-muted-foreground truncate max-w-xs">
                            {mailbox.delegates.length === 1
                              ? `${mailbox.delegates[0].email} · ${sharedAccessLabels[mailbox.delegates[0].accessLevel]}`
                              : mailbox.delegates.map((d) => d.email.split("@")[0]).slice(0, 3).join(", ") +
                                (mailbox.delegates.length > 3 ? ` +${mailbox.delegates.length - 3}` : "")}
                          </p>
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="py-3.5 pr-5 text-right">
                      <div className="inline-flex items-center justify-end gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          className="min-h-control px-3 rounded-lg"
                          onClick={() => openManageAccess(mailbox)}
                        >
                          Manage access
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-9 w-9 text-muted-foreground hover:text-destructive hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-lg"
                          aria-label={`Delete ${mailbox.email}`}
                          onClick={() => setDeletingSharedMailbox(mailbox)}
                        >
                          <Trash2 className="size-4" strokeWidth={1.5} aria-hidden="true" />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>

      {/* Delete confirmation */}
      <AlertDialog open={Boolean(deletingSharedMailbox)} onOpenChange={(open) => { if (!open) setDeletingSharedMailbox(null) }}>
        <AlertDialogContent className="max-w-md rounded-xl">
          <AlertDialogHeader>
            <AlertDialogTitle>Delete shared inbox?</AlertDialogTitle>
            <AlertDialogDescription>
              Your team will lose access to <span className="break-all font-medium text-foreground">{deletingSharedMailbox?.email}</span>. Delete this inbox only if it is no longer needed.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="min-h-control-lg rounded-lg">Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="min-h-control-lg rounded-lg bg-destructive text-white hover:bg-destructive/90"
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

      {/* Add shared inbox dialog — matches Create Account */}
      <Dialog open={isAddSharedOpen} onOpenChange={setIsAddSharedOpen}>
        <DialogContent className="max-h-[calc(100dvh_-_2rem)] w-[calc(100%_-_2rem)] max-w-xl overflow-y-auto rounded-xl border border-border bg-card p-0">
          <DialogHeader className="p-6 border-b border-border">
            <DialogTitle className="font-headline font-semibold text-base text-foreground">
              Add shared inbox
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              Create an address your team can share without sharing a password. You can add more people later.
            </DialogDescription>
          </DialogHeader>

          <div className="p-6 space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="shared-inbox-name" className="text-sm font-medium text-foreground">Inbox name</Label>
              <Input
                id="shared-inbox-name"
                value={smDisplayName}
                onChange={(e) => setSmDisplayName(e.target.value)}
                placeholder="Support Desk"
                className="min-h-control-lg border-border rounded-lg"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="shared-inbox-address" className="text-sm font-medium text-foreground">Email address</Label>
              <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-0">
                <Input
                  id="shared-inbox-address"
                  value={smLocalPart}
                  onChange={(e) => setSmLocalPart(e.target.value)}
                  placeholder="support"
                  className="min-h-control-lg font-mono border-border rounded-lg sm:rounded-r-none"
                />
                <div className="min-h-11 px-3 bg-background border border-border rounded-lg sm:rounded-l-none sm:border-l-0 flex items-center text-xs font-mono text-muted-foreground break-all">
                  @{domain || "example.com"}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_180px] gap-3">
              <div className="relative space-y-1.5">
                <Label htmlFor="shared-inbox-person" className="text-sm font-medium text-foreground">
                  First person <span className="text-muted-foreground font-normal">(optional)</span>
                </Label>
                <Input
                  id="shared-inbox-person"
                  value={smDelegateEmail}
                  onFocus={() => setShowSmDelegateSuggestions(true)}
                  onBlur={() => setTimeout(() => setShowSmDelegateSuggestions(false), 150)}
                  onChange={(e) => {
                    setSmDelegateEmail(e.target.value)
                    setShowSmDelegateSuggestions(true)
                  }}
                  placeholder={`Search @${domain || "domain.com"}...`}
                  className="min-h-control-lg border-border rounded-lg"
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
                  <p className="text-xs text-rose-600 dark:text-rose-400">
                    {getDelegateValidationError(smDelegateEmail)}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="shared-inbox-access" className="text-sm font-medium text-foreground">Permission</Label>
                <Select value={smDelegateAccess} onValueChange={(v) => setSmDelegateAccess(v as SharedMailboxDelegate["accessLevel"])}>
                  <SelectTrigger id="shared-inbox-access" className="min-h-control-lg border-border rounded-lg">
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
          </div>

          <DialogFooter className="p-4 bg-background border-t border-border gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setIsAddSharedOpen(false)}
              className="min-h-control px-4 font-medium rounded-lg"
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
                    toast({ title: "Shared inbox created" })
                  }
                  return res
                })
              }}
              className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium min-h-control px-4 rounded-lg"
            >
              Create shared inbox
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Manage access dialog — matches Create Account */}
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
        <DialogContent className="max-h-[calc(100dvh_-_2rem)] w-[calc(100%_-_2rem)] max-w-xl overflow-y-auto rounded-xl border border-border bg-card p-0">
          <DialogHeader className="p-6 border-b border-border">
            <DialogTitle className="font-headline font-semibold text-base text-foreground">
              Manage access
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              Choose who can read or reply from{" "}
              <span className="font-mono font-medium text-foreground">
                {editingSharedMailbox?.email}
              </span>
              .
            </DialogDescription>
          </DialogHeader>

          <div className="p-6 space-y-5">
            <div className="space-y-2">
              <Label htmlFor="add-member-email" className="text-sm font-medium text-foreground">Add a person</Label>
              <div className="flex flex-col sm:flex-row gap-2">
                <div className="relative flex-1">
                  <Input
                    id="add-member-email"
                    value={newDelegateEmail}
                    onFocus={() => setShowNewDelegateSuggestions(true)}
                    onBlur={() => setTimeout(() => setShowNewDelegateSuggestions(false), 150)}
                    onChange={(e) => {
                      setNewDelegateEmail(e.target.value)
                      setShowNewDelegateSuggestions(true)
                    }}
                    placeholder={`teammate@${domain || "example.com"}`}
                    className="min-h-control-lg border-border rounded-lg"
                  />
                  {showNewDelegateSuggestions &&
                    filterDomainUserSuggestions(
                      newDelegateEmail,
                      [
                        ...(editingSharedMailbox ? [editingSharedMailbox.email] : []),
                        ...editingDelegates.map((d) => d.email),
                      ]
                    ).length > 0 && (
                      <div className="absolute z-20 mt-1 w-full rounded-lg border border-border bg-card shadow-lg py-1 max-h-44 overflow-auto divide-y divide-border">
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
                            className="w-full text-left px-3 py-2 text-xs hover:bg-background flex items-center justify-between gap-2"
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
                  <SelectTrigger className="min-h-control-lg w-full sm:w-40 border-border rounded-lg">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="FULL_ACCESS">Read and send</SelectItem>
                    <SelectItem value="SEND_AS">Send only</SelectItem>
                    <SelectItem value="READ_ONLY">Read only</SelectItem>
                  </SelectContent>
                </Select>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-control-lg px-4 rounded-lg shrink-0"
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
                  <p className="text-xs text-rose-600 dark:text-rose-400">
                    {getDelegateValidationError(newDelegateEmail, editingSharedMailbox?.email)}
                  </p>
                )}
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label className="text-sm font-medium text-foreground">
                  People with access ({editingDelegates.length})
                </Label>
              </div>
              {editingDelegates.length === 0 ? (
                <p className="text-xs text-muted-foreground rounded-lg border border-dashed border-border p-4 text-center">
                  No one has access yet. Add at least one person so your team can receive and reply to mail sent here.
                </p>
              ) : (
                <div className="divide-y divide-border rounded-lg border border-border overflow-hidden max-h-60 overflow-y-auto">
                  {editingDelegates.map((del) => (
                    <div
                      key={del.email}
                      className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-3.5 py-2.5 bg-card"
                    >
                      <span className="text-sm font-mono text-foreground truncate">{del.email}</span>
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
                          <SelectTrigger className="h-9 w-36 text-xs rounded-lg">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="FULL_ACCESS">Read and send</SelectItem>
                            <SelectItem value="SEND_AS">Send only</SelectItem>
                            <SelectItem value="READ_ONLY">Read only</SelectItem>
                          </SelectContent>
                        </Select>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-9 px-2.5 text-xs text-destructive hover:text-destructive hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-lg"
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

          <DialogFooter className="p-4 bg-background border-t border-border gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-control px-4 font-medium rounded-lg"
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
                  `Update shared inbox access (${targetMailbox.email})`,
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
              className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium min-h-control px-4 rounded-lg"
            >
              Save changes
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

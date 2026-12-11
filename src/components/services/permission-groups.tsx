"use client"

import { useState } from "react"
import { deletePermissionGroup, listPermissionGroups, savePermissionGroup } from "@/app/actions/team"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { MAIL_ADMIN_PERMISSIONS } from "@/lib/team-permissions"
import { useUser } from "@/firebase"

type GroupData = Extract<Awaited<ReturnType<typeof listPermissionGroups>>, { success: true }>["data"]
type Draft = { id?: string; name: string; description: string; permissions: string[] }
type RequestStepUp = (request: { label: string; run: (token: string) => Promise<void> } | null) => void

const newGroup: Draft = { name: "", description: "", permissions: [] }

export function PermissionGroups({ accountId, data, onChange, requestStepUp }: {
  accountId: string
  data: GroupData
  onChange: () => Promise<void>
  requestStepUp: RequestStepUp
}) {
  const { user } = useUser()
  const [draft, setDraft] = useState<Draft | null>(null)
  const [deleting, setDeleting] = useState<GroupData["groups"][number] | null>(null)
  const [feedback, setFeedback] = useState("")
  return (
    <section className="space-y-4 rounded-xl border border-border bg-card p-5" aria-labelledby="permission-groups-heading">
      <div className="flex items-center justify-between gap-2">
        <h2 id="permission-groups-heading" className="font-semibold">Permission groups</h2>
        <Button variant="outline" onClick={() => { setDeleting(null); setDraft(newGroup) }}>Create group</Button>
      </div>
      <ul className="divide-y divide-border">
        {data.groups.map(group => (
          <li key={group.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <div>
              <p className="text-sm font-medium">{group.name}</p>
              {(group.description || group.isSystem) && <p className="text-sm text-muted-foreground">{group.description || "Built-in group"}</p>}
            </div>
            {!group.isSystem && <div className="flex gap-1">
              <Button variant="ghost" onClick={() => { setDeleting(null); setDraft(group) }}>Edit</Button>
              <Button variant="ghost" onClick={() => { setDraft(null); setDeleting(group) }}>Delete</Button>
            </div>}
          </li>
        ))}
      </ul>
      {draft && (
        <form className="space-y-3 border-t border-border pt-4" onSubmit={event => {
          event.preventDefault()
          if (!user) return
          requestStepUp({ label: "save this permission group", run: async token => {
            const result = await savePermissionGroup(await user.getIdToken(), accountId, draft, token)
            setFeedback(result.success ? "Permission group saved." : result.error || "Could not save the group.")
            if (result.success) { setDraft(null); await onChange() }
          } })
        }}>
          <Label htmlFor="permission-group-name">Group name</Label>
          <Input id="permission-group-name" value={draft.name} maxLength={80} onChange={event => setDraft({ ...draft, name: event.target.value })} required />
          <Label htmlFor="permission-group-description">Description</Label>
          <Input id="permission-group-description" value={draft.description} maxLength={300} onChange={event => setDraft({ ...draft, description: event.target.value })} />
          <fieldset className="grid gap-1 sm:grid-cols-2">
            <legend className="mb-2 text-sm font-medium">Permissions</legend>
            {MAIL_ADMIN_PERMISSIONS.map(permission => (
              <label key={permission} className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={draft.permissions.includes(permission)} onChange={event => setDraft({
                  ...draft,
                  permissions: event.target.checked ? [...draft.permissions, permission] : draft.permissions.filter(item => item !== permission),
                })} />
                {permission}
              </label>
            ))}
          </fieldset>
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={() => setDraft(null)}>Cancel</Button>
            <Button type="submit" disabled={!draft.permissions.length}>Save group</Button>
          </div>
        </form>
      )}
      {deleting && <div className="space-y-2 border-t border-border pt-3">
        <p className="text-sm">Delete {deleting.name}? Members and pending invites will lose permissions from this group.</p>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => setDeleting(null)}>Cancel</Button>
          <Button variant="destructive" onClick={() => {
            if (!user) return
            requestStepUp({ label: "delete this permission group", run: async token => {
              const result = await deletePermissionGroup(await user.getIdToken(), accountId, deleting.id, token)
              setFeedback(result.success ? "Permission group deleted." : result.error || "Could not delete the group.")
              if (result.success) { setDeleting(null); await onChange() }
            } })
          }}>Delete group</Button>
        </div>
      </div>}
      {feedback && <p role="status" className="text-sm">{feedback}</p>}
    </section>
  )
}

"use client"

import { useCallback, useEffect, useState } from "react"
import { Check, Copy, ExternalLink, RefreshCw } from "lucide-react"
import { useUser } from "@/firebase"
import { mailMcpAccess } from "@/app/actions/mail-mcp"
import type { Policy } from "@/lib/mail-mcp-policy"
import { Button } from "@/components/ui/button"
import { StepUpMfaDialog } from "@/components/security/step-up-mfa-dialog"

const modes = [
  ["draft-only", "Draft-Only", "Allow reading, directory lookups and drafting. Block sending, scheduling and mailbox changes."],
  ["allow", "Allow All", "Allow each token’s selected permissions. Sending still requires explicit consent and follows mail policies."],
  ["disabled", "Disabled", "Block all MCP requests and new tokens. Members can still revoke existing tokens."],
] as const
const permissions = [
  ["read", "search_emails, get_thread, get_attachment, list_folders"],
  ["draft", "create_draft"],
  ["directory", "search_directory"],
  ["shared", "list_shared_inboxes, get_shared_inbox_queue"],
  ["write", "update_email_flags, bulk_triage"],
  ["send", "send_email, schedule_send"],
]
const endpoint = "https://mail.revlet.me/api/mcp"

export function MailApiTools({ orgId }: { orgId: string }) {
  const { user } = useUser()
  const [data, setData] = useState<Awaited<ReturnType<typeof mailMcpAccess>>>()
  const [choice, setChoice] = useState<Policy>()
  const [busy, setBusy] = useState(false)
  const [challenge, setChallenge] = useState(false)
  const [notice, setNotice] = useState("")
  const [copied, setCopied] = useState(false)

  const sync = useCallback(async (value?: Policy, stepUp?: string) => {
    if (!user) return
    setBusy(true)
    setNotice("")
    try {
      const result = await mailMcpAccess(await user.getIdToken(), orgId, value, stepUp)
      setData(result)
      setChoice(result.policy)
      if (value) setNotice("Organization access updated.")
    } catch {
      setNotice("Could not verify access. Check your organization or security admin permissions and try again.")
    } finally {
      setBusy(false)
    }
  }, [orgId, user])
  useEffect(() => { void sync() }, [sync])

  return <div className="space-y-6 text-sm">
    <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <section className="space-y-4 rounded-xl border bg-card p-4 sm:p-6">
        <h2 className="text-base font-semibold">AI &amp; MCP Access</h2>
        <p className="text-muted-foreground">Set what connected assistants can do across this organization. Changes also apply to queued sends.</p>
        {data && <fieldset disabled={busy} className="divide-y rounded-lg border">
          <legend className="sr-only">Access policy</legend>
          {modes.map(([value, label, detail]) =>
            <label key={value} className="flex cursor-pointer items-start gap-3 p-4">
              <input type="radio" name="mcp-policy" value={value} checked={choice === value} onChange={() => setChoice(value)} className="mt-1 accent-foreground" />
              <span><span className="font-medium">{label}</span>
                {data.policy === value && <span className="ml-2 rounded bg-muted px-2 py-0.5 text-xs">Current</span>}
                <span className="mt-1 block text-muted-foreground">{detail}</span></span>
            </label>)}
        </fieldset>}
        <div className="flex items-center gap-3">
          {data ? <Button disabled={choice === data.policy} loading={busy} onClick={() => setChallenge(true)}>Save policy</Button>
            : <Button variant="outline" loading={busy} onClick={() => sync()}>{busy ? "Checking access" : "Retry"}</Button>}
          <span role="status" className="text-muted-foreground">{notice}</span>
        </div>
      </section>
      <section className="min-w-0 space-y-4 rounded-xl border bg-card p-4 sm:p-6">
        <h2 className="text-base font-semibold">Connect an assistant</h2>
        <p className="text-muted-foreground">Use the Model Context Protocol (MCP) to search mail, prepare replies and manage shared inboxes. Each member connects their own mailbox.</p>
        <div className="space-y-2">
          <p className="font-medium">Streamable HTTP endpoint</p>
          <div className="flex items-center justify-between gap-2 rounded-lg bg-muted px-3 py-2">
            <code className="break-all text-xs">{endpoint}</code>
            <Button size="icon-sm" variant="ghost" aria-label={copied ? "Copied" : "Copy endpoint"} className="shrink-0"
              onClick={async () => {
                try { await navigator.clipboard.writeText(endpoint); setCopied(true); setTimeout(() => setCopied(false), 2000) }
                catch { setNotice("Select the endpoint to copy it manually.") }
              }}>{copied ? <Check /> : <Copy />}</Button>
          </div>
        </div>
        <p className="text-muted-foreground">Sign in with OAuth or create a scoped token in RevletMail under Settings → API &amp; MCP. Copy the HTTP or local stdio configuration there.</p>
        <Button asChild variant="outline"><a href="https://mail.revlet.me/mail/inbox?settings=mcp" target="_blank" rel="noopener noreferrer">Open API &amp; MCP <ExternalLink /></a></Button>
        <details className="border-t pt-4">
          <summary className="cursor-pointer font-medium">12 tools and required permissions</summary>
          <dl className="mt-3 space-y-3 text-xs">
            {permissions.map(([scope, tools]) => <div key={scope}>
              <dt className="font-mono font-medium">mail:{scope}</dt>
              <dd className="mt-1 break-words font-mono leading-relaxed text-muted-foreground">{tools}</dd>
            </div>)}
          </dl>
          <p className="mt-3 text-xs text-muted-foreground">Replies also require read access. Shared mail requires the shared scope and current delegation.</p>
        </details>
      </section>
    </div>
    {data && <section className="rounded-xl border bg-card">
      <div className="flex items-center justify-between gap-3 p-4 sm:px-6">
        <h2 className="text-base font-semibold">Recent MCP activity</h2>
        <Button size="sm" variant="outline" loading={busy} onClick={() => sync()}>{!busy && <RefreshCw />} Refresh</Button>
      </div>
      {data.events?.length ? <ul className="divide-y border-t">
        {data.events.map(event => <li key={event.id} className="grid gap-1 break-all px-4 py-3 sm:grid-cols-3 sm:gap-4 sm:px-6">
          <span>{event.actor}</span>
          <span><span className="text-muted-foreground">{event.action.replace("MCP_", "").toLowerCase()} </span><code className="text-xs">{event.target}</code></span>
          <time dateTime={event.date} className="text-muted-foreground sm:text-right">{new Date(event.date).toLocaleString()}</time>
        </li>)}
      </ul> : <p className="border-t p-4 text-muted-foreground sm:px-6">{data.events ? "No MCP activity recorded yet." : "Activity is unavailable. Refresh to try again."}</p>}
    </section>}
    <StepUpMfaDialog open={challenge} onOpenChange={setChallenge} actionLabel="Change organization MCP access"
      onVerified={token => { setChallenge(false); void sync(choice, token) }} />
  </div>
}

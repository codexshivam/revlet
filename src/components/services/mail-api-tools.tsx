"use client"

import { useCallback, useEffect, useState } from "react"
import { Check, ChevronDown, Copy, ExternalLink, Terminal } from "lucide-react"
import { useUser } from "@/firebase"
import { mailMcpAccess } from "@/app/actions/mail-mcp"
import type { Policy } from "@/lib/mail-mcp-policy"
import { Button } from "@/components/ui/button"
import { StepUpMfaDialog } from "@/components/security/step-up-mfa-dialog"
import { cn } from "@/lib/utils"

const modes = [
  [
    "draft-only",
    "Draft-Only",
    "Allow reading, directory lookups, and drafting. Block sending, scheduling, and mailbox mutations.",
  ],
  [
    "allow",
    "Allow All",
    "Allow each token’s selected permissions. Sending still requires explicit consent and follows mail policies.",
  ],
  [
    "disabled",
    "Disabled",
    "Block all MCP requests and new tokens. Members can still revoke existing tokens.",
  ],
] as const

const toolRows: Array<[string, string]> = [
  ["search_emails", "mail:read"],
  ["get_thread", "mail:read"],
  ["get_attachment", "mail:read"],
  ["list_folders", "mail:read"],
  ["create_draft", "mail:draft"],
  ["search_directory", "mail:directory"],
  ["list_shared_inboxes", "mail:shared"],
  ["get_shared_inbox_queue", "mail:shared"],
  ["update_email_flags", "mail:write"],
  ["bulk_triage", "mail:write"],
  ["send_email", "mail:send"],
  ["schedule_send", "mail:send"],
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
  const [toolsExpanded, setToolsExpanded] = useState(false)

  const sync = useCallback(
    async (value?: Policy, stepUp?: string) => {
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
    },
    [orgId, user]
  )

  useEffect(() => {
    void sync()
  }, [sync])

  const isDirty = Boolean(data && choice && choice !== data.policy)

  return (
    <div className="space-y-6 text-sm">
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-12">
        {/* Left Column (7/12): AI & MCP Access Policy */}
        <section className="lg:col-span-7 overflow-hidden rounded-xl border border-border bg-card">
          <div className="border-b border-border p-5 sm:p-6">
            <h2 className="text-base font-semibold tracking-tight text-foreground">AI &amp; MCP Access</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Set what connected assistants can do across this organization. Changes also apply to queued sends.
            </p>
          </div>

          <div className="p-5 sm:p-6">
            {data ? (
              <fieldset disabled={busy} className="space-y-3">
                <legend className="sr-only">Access policy</legend>
                {modes.map(([value, label, detail]) => {
                  const selected = choice === value
                  const isCurrent = data.policy === value
                  return (
                    <label
                      key={value}
                      className={cn(
                        "flex cursor-pointer items-start gap-3.5 rounded-lg border p-4 transition-colors",
                        selected
                          ? "border-foreground/40 bg-muted/50"
                          : "border-border bg-card hover:bg-muted/30"
                      )}
                    >
                      <input
                        type="radio"
                        name="mcp-policy"
                        value={value}
                        checked={selected}
                        onChange={() => setChoice(value)}
                        className="mt-1 h-4 w-4 shrink-0 accent-foreground"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-foreground">{label}</span>
                          {isCurrent && (
                            <span className="inline-flex items-center rounded-full border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 px-2 py-0.5 text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">
                              Current
                            </span>
                          )}
                        </span>
                        <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
                          {detail}
                        </span>
                      </span>
                    </label>
                  )
                })}
              </fieldset>
            ) : (
              <div className="flex flex-col items-start gap-3 rounded-lg border border-border bg-muted/30 p-4">
                <p className="text-xs text-muted-foreground">
                  {busy ? "Checking organization MCP policy..." : notice || "Unable to load organization MCP policy."}
                </p>
                {!busy && (
                  <Button variant="outline" size="sm" onClick={() => void sync()}>
                    Retry
                  </Button>
                )}
              </div>
            )}
          </div>

          {/* Recessed Footer Action Bar */}
          <div className="flex flex-col gap-3 border-t border-border bg-muted/40 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-6">
            <span role="status" className="text-xs text-muted-foreground">
              {notice ||
                (isDirty
                  ? "Unsaved policy change — MFA verification required to save."
                  : data
                    ? "Policy is up to date."
                    : "Awaiting policy status.")}
            </span>
            {data && (
              <Button
                size="sm"
                disabled={!isDirty}
                loading={busy}
                onClick={() => setChallenge(true)}
                className="w-full sm:w-auto"
              >
                Save policy
              </Button>
            )}
          </div>
        </section>

        {/* Right Column (5/12): Connect an Assistant */}
        <section className="lg:col-span-5 min-w-0 overflow-hidden rounded-xl border border-border bg-card">
          <div className="border-b border-border p-5 sm:p-6">
            <h2 className="text-base font-semibold tracking-tight text-foreground">Connect an assistant</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Use the Model Context Protocol (MCP) to search mail, prepare replies, and manage shared inboxes. Each member connects their own mailbox.
            </p>
          </div>

          <div className="space-y-5 p-5 sm:p-6">
            <div className="space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Streamable HTTP endpoint
              </p>
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2">
                <code className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">{endpoint}</code>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={copied ? "Copied" : "Copy endpoint"}
                  className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(endpoint)
                      setCopied(true)
                      setTimeout(() => setCopied(false), 2000)
                    } catch {
                      setNotice("Select the endpoint to copy it manually.")
                    }
                  }}
                >
                  {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                </Button>
              </div>
            </div>

            <p className="text-xs leading-relaxed text-muted-foreground">
              Sign in with OAuth or create a scoped token in RevletMail under{" "}
              <span className="font-medium text-foreground">Settings → API &amp; MCP</span>. Copy the HTTP or local stdio configuration there.
            </p>

            <Button asChild variant="outline" size="sm" className="w-full sm:w-auto">
              <a
                href="https://mail.revlet.me/mail/inbox?settings=mcp"
                target="_blank"
                rel="noopener noreferrer"
              >
                <Terminal className="size-3.5" />
                Open API &amp; MCP
                <ExternalLink className="size-3.5 text-muted-foreground" />
              </a>
            </Button>
          </div>

          {/* Collapsible Disclosure Footer */}
          <div className="border-t border-border bg-muted/30">
            <button
              type="button"
              aria-expanded={toolsExpanded}
              onClick={() => setToolsExpanded((prev) => !prev)}
              className="flex w-full items-center justify-between gap-3 px-5 py-3.5 text-left text-xs font-semibold text-foreground transition-colors hover:bg-muted/60 sm:px-6"
            >
              <span className="flex items-center gap-2">
                <span>12 tools and required permissions</span>
                <span className="inline-flex items-center rounded-full border border-border bg-card px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
                  {toolRows.length}
                </span>
              </span>
              <ChevronDown
                className={cn(
                  "size-4 shrink-0 text-muted-foreground transition-transform duration-150",
                  toolsExpanded && "rotate-180"
                )}
                aria-hidden="true"
              />
            </button>

            {toolsExpanded && (
              <div className="border-t border-border bg-card px-5 py-4 sm:px-6 space-y-3">
                <div className="overflow-hidden rounded-lg border border-border divide-y divide-border">
                  {toolRows.map(([tool, scope]) => (
                    <div
                      key={tool}
                      className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                    >
                      <code className="font-mono text-foreground truncate">{tool}</code>
                      <code className="shrink-0 rounded border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                        {scope}
                      </code>
                    </div>
                  ))}
                </div>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  Replies also require <code className="font-mono text-foreground">mail:read</code> access. Shared mail requires the <code className="font-mono text-foreground">mail:shared</code> scope and current delegation.
                </p>
              </div>
            )}
          </div>
        </section>
      </div>

      <StepUpMfaDialog
        open={challenge}
        onOpenChange={setChallenge}
        actionLabel="Change organization MCP access"
        onVerified={(token) => {
          setChallenge(false)
          void sync(choice, token)
        }}
      />
    </div>
  )
}

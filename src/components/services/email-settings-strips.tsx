"use client"

import { useState } from "react"
import { Check, CheckCircle2, Clock, Copy, Info, Server } from "lucide-react"
import type { MailRequiredDnsRecord } from "@/app/actions/email-service"
import { Button } from "@/components/ui/button"

export function DnsPostureStrip({ records }: { records: MailRequiredDnsRecord[] }) {
  const mx = records.find((r) => r.type.toUpperCase() === "MX")
  const dkim = records.find(
    (r) => r.type.toUpperCase() === "TXT" && (r.name.toLowerCase().includes("domainkey") || r.content.toLowerCase().includes("v=dkim1"))
  )
  const spf = records.find(
    (r) => r.type.toUpperCase() === "TXT" && r.content.toLowerCase().includes("v=spf1")
  )
  const dmarc = records.find(
    (r) => r.type.toUpperCase() === "TXT" && (r.name.toLowerCase().includes("_dmarc") || r.content.toLowerCase().includes("v=dmarc1"))
  )

  const cards = [
    {
      label: "Inbound Routing (MX)",
      value: mx?.content || "mx.revlet.me",
      meta: mx?.priority !== undefined && mx?.priority !== null ? `Priority ${mx.priority}` : "Primary MX",
      record: mx,
    },
    {
      label: "DKIM Signing",
      value: dkim ? "2048-bit RSA" : "Not configured",
      meta: dkim?.verified ? "Active" : dkim ? "Pending" : "Required",
      record: dkim,
    },
    {
      label: "SPF Policy",
      value: spf?.content.includes("-all") ? "Fail (-all)" : spf?.content.includes("~all") ? "SoftFail (~all)" : spf ? "Configured" : "Not configured",
      meta: spf?.verified ? "Verified" : spf?.required === false ? "Optional" : "Pending",
      record: spf,
    },
    {
      label: "DMARC Enforcement",
      value: dmarc?.content.match(/p=(reject|quarantine|none)/i)?.[0] || (dmarc ? "Configured" : "Not configured"),
      meta: dmarc?.verified ? "Verified" : dmarc?.required === false ? "Optional" : "Pending",
      record: dmarc,
    },
  ]

  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4 items-stretch">
      {cards.map((item) => {
        const verified = Boolean(item.record?.verified)
        const optional = item.record?.required === false && !verified
        return (
          <div
            key={item.label}
            className="flex flex-col justify-between gap-2.5 rounded-xl border border-border bg-card p-4"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">{item.label}</span>
              {verified ? (
                <CheckCircle2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
              ) : optional ? (
                <Info className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              ) : (
                <Clock className="size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              )}
            </div>
            <div className="flex items-baseline justify-between gap-2 min-w-0">
              <code className="truncate font-mono text-xs font-semibold text-foreground">{item.value}</code>
              <span
                className={
                  verified
                    ? "shrink-0 text-[11px] font-medium text-emerald-700 dark:text-emerald-400"
                    : optional
                      ? "shrink-0 text-[11px] font-medium text-muted-foreground"
                      : "shrink-0 text-[11px] font-medium text-amber-700 dark:text-amber-400"
                }
              >
                {item.meta}
              </span>
            </div>
          </div>
        )
      })}
    </div>
  )
}

const MAIL_ENDPOINTS = [
  { label: "IMAP Server (TLS)", port: "Port 993", host: "imap.revlet.me" },
  { label: "POP3 Server (TLS)", port: "Port 995", host: "pop.revlet.me" },
  { label: "SMTP Relay (TLS)", port: "Port 465", host: "smtp.revlet.me" },
] as const

export function MailEndpointsStrip() {
  const [copiedHost, setCopiedHost] = useState<string | null>(null)

  const copyHost = async (host: string) => {
    try {
      await navigator.clipboard.writeText(host)
      setCopiedHost(host)
      setTimeout(() => setCopiedHost((prev) => (prev === host ? null : prev)), 2000)
    } catch {
      // Clipboard unavailable
    }
  }

  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-3 items-stretch">
      {MAIL_ENDPOINTS.map((ep) => {
        const isCopied = copiedHost === ep.host
        return (
          <div
            key={ep.host}
            className="flex flex-col justify-between gap-3 rounded-xl border border-border bg-card p-4"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <Server className="size-3.5 shrink-0" aria-hidden="true" />
                {ep.label}
              </span>
              <span className="inline-flex items-center rounded border border-border bg-muted/60 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
                {ep.port}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-1.5">
              <code className="truncate font-mono text-xs font-semibold text-foreground">{ep.host}</code>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={() => void copyHost(ep.host)}
                aria-label={`Copy ${ep.label} hostname`}
                className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
              >
                {isCopied ? (
                  <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                ) : (
                  <Copy className="size-3.5" aria-hidden="true" />
                )}
              </Button>
            </div>
          </div>
        )
      })}
    </div>
  )
}

"use client"

import { useEffect, useState } from "react"
import { AlertTriangle, Check, ChevronDown, Copy } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import type { MailRequiredDnsRecord } from "@/app/actions/email-service"

const fields = ["Type", "Name", "Value", "Priority", "Status"] as const

function formatSplitTxtRecord(value: string, chunkSize = 255): string {
  const chunks: string[] = []
  for (let i = 0; i < value.length; i += chunkSize) {
    chunks.push(`"${value.slice(i, i + chunkSize)}"`)
  }
  return chunks.join(" ")
}

export function EmailDomainRecords({
  records,
  domain,
  defaultOpen = true,
}: {
  records: MailRequiredDnsRecord[]
  domain: string
  defaultOpen?: boolean
}) {
  const [copyFeedback, setCopyFeedback] = useState<{
    key?: string
    message: string
  } | null>(null)
  useEffect(() => {
    if (!copyFeedback) return
    const timer = setTimeout(() => setCopyFeedback(null), 2000)
    return () => clearTimeout(timer)
  }, [copyFeedback])
  if (records.length === 0) return null

  return (
    <details open={defaultOpen || undefined} className="group rounded-lg border border-border bg-card">
      <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-sm font-medium text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 break-words">DNS records for {domain}</span>
        <ChevronDown className="size-4 shrink-0 text-muted-foreground group-open:rotate-180" aria-hidden="true" />
      </summary>

      <div className="border-t border-border">
        <p className="border-b border-border bg-background/60 px-4 py-2 text-xs text-muted-foreground">
          If your DNS provider appends <span className="font-mono text-foreground">.{domain}</span> automatically, use{" "}
          <span className="font-mono text-foreground">@</span> for the root domain and enter only the prefix before{" "}
          <span className="font-mono text-foreground">.{domain}</span>.
        </p>
        <div role="status" className={copyFeedback && !copyFeedback.key ? "px-4 py-2 text-sm text-foreground" : "sr-only"}>
          {copyFeedback?.message}
        </div>
        <div className="hidden lg:block">
          <Table className="table-fixed text-xs">
            <caption className="sr-only">DNS records for {domain}</caption>
            <TableHeader className="bg-background">
              <TableRow className="hover:bg-transparent">
                {fields.map((field) => (
                  <TableHead key={field} scope="col" className="h-10 px-3 first:w-16 [&:nth-child(2)]:w-1/4 [&:nth-child(4)]:w-16 last:w-28">
                    {field}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {records.map((record) => (
                <TableRow key={record.id}>
                  {fields.map((field) => (
                    <TableCell key={field} className="px-3 py-2.5 align-top">
                      <DnsCell record={record} field={field} copiedKey={copyFeedback?.key} onCopyFeedback={setCopyFeedback} />
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>

        <ul aria-label={`DNS records for ${domain}`} className="divide-y divide-border lg:hidden">
          {records.map((record) => (
            <li key={record.id} className="px-4 py-3">
              <dl className="space-y-2 text-sm">
                {fields.map((field) => (
                  <div key={field} className="grid grid-cols-[4rem_minmax(0,1fr)] items-start gap-2">
                    <dt className="text-muted-foreground">{field}</dt>
                    <dd>
                      <DnsCell record={record} field={field} copiedKey={copyFeedback?.key} onCopyFeedback={setCopyFeedback} />
                    </dd>
                  </div>
                ))}
              </dl>
            </li>
          ))}
        </ul>
      </div>
    </details>
  )
}

function DnsCell({
  record,
  field,
  copiedKey,
  onCopyFeedback,
}: {
  record: MailRequiredDnsRecord
  field: (typeof fields)[number]
  copiedKey?: string
  onCopyFeedback: (feedback: { key?: string; message: string }) => void
}) {
  if (field === "Type") return <span className="font-mono font-medium text-foreground">{record.type}</span>
  if (field === "Priority") return <span className="tabular-nums text-foreground">{record.priority ?? "—"}</span>
  if (field === "Status") {
    if (record.verified) {
      return (
        <span className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300">
          <Check className="size-3" aria-hidden="true" />
          Verified
        </span>
      )
    }
    if (record.required === false) {
      return (
        <span className="inline-flex items-center rounded border border-border bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
          Optional
        </span>
      )
    }
    return (
      <span className="inline-flex items-center rounded border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
        Pending
      </span>
    )
  }

  const value = field === "Name" ? record.name : record.content
  const key = `${record.id}-${field}`
  const splitKey = `${record.id}-split`
  const copied = copiedKey === key
  const splitCopied = copiedKey === splitKey
  const isLongTxt = field === "Value" && record.type === "TXT" && record.content.length > 255

  const copyValue = async (text: string, targetKey: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text)
      onCopyFeedback({ key: targetKey, message: `${label} copied` })
    } catch {
      onCopyFeedback({ message: "Clipboard unavailable. Select the text to copy it manually." })
    }
  }

  return (
    <div className="space-y-1.5">
      <div className="flex items-start gap-1">
        <span className="min-w-0 flex-1 select-all font-mono text-foreground [overflow-wrap:anywhere]">{value}</span>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="-my-2 size-11 shrink-0 text-muted-foreground lg:size-8"
          aria-label={`Copy ${field.toLowerCase()} for ${record.type} record ${record.name}`}
          onClick={() => copyValue(value, key, field)}
        >
          {copied ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
        </Button>
      </div>
      {field === "Name" && record.purpose && (
        <p className="text-[11px] text-muted-foreground">{record.purpose}</p>
      )}
      {isLongTxt && (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2 text-[11px] font-medium"
            onClick={() => copyValue(formatSplitTxtRecord(record.content), splitKey, "Split 255-char TXT value")}
          >
            {splitCopied ? (
              <Check className="mr-1.5 size-3" aria-hidden="true" />
            ) : (
              <Copy className="mr-1.5 size-3" aria-hidden="true" />
            )}
            {splitCopied ? "Copied split value" : "Copy 255-char split format"}
          </Button>
          <span className="text-[11px] text-muted-foreground">
            Use if your DNS provider truncates TXT records at 255 characters.
          </span>
        </div>
      )}
      {field === "Value" && !record.verified && record.note && (
        <p className="flex items-start gap-1.5 rounded border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>{record.note}</span>
        </p>
      )}
    </div>
  )
}

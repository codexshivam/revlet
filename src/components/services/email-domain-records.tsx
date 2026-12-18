"use client"

import { useEffect, useMemo, useState } from "react"
import { Check, ChevronDown, Copy } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import type { MailRequiredDnsRecord } from "@/app/actions/email-service"
import { cn } from "@/lib/utils"

type RecordFilter = "all" | "required" | "optional"

export function EmailDomainRecords({
  records,
  domain,
  defaultOpen = true,
}: {
  records: MailRequiredDnsRecord[]
  domain: string
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  const [filter, setFilter] = useState<RecordFilter>("all")
  const [copyFeedback, setCopyFeedback] = useState<{
    key?: string
    message: string
  } | null>(null)

  useEffect(() => {
    if (!copyFeedback) return
    const timer = setTimeout(() => setCopyFeedback(null), 2000)
    return () => clearTimeout(timer)
  }, [copyFeedback])

  const filteredRecords = useMemo(() => {
    if (filter === "required") return records.filter((r) => r.required !== false)
    if (filter === "optional") return records.filter((r) => r.required === false)
    return records
  }, [records, filter])

  if (records.length === 0) return null

  return (
    <div className="space-y-3">
      {/* Sub-toolbar: Title + Count Pill + Segmented Filter + Collapse */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm font-semibold text-foreground truncate">
            DNS records for <span className="font-mono">{domain}</span>
          </span>
          <span className="inline-flex items-center rounded-full border border-border bg-muted/60 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
            {filteredRecords.length}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Filter DNS records"
            className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-muted/50 p-0.5 text-xs"
          >
            {(
              [
                ["all", "All"],
                ["required", "Required"],
                ["optional", "Optional"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={cn(
                  "rounded-md px-2.5 py-1 font-medium transition-colors",
                  filter === key
                    ? "bg-card text-foreground border border-border"
                    : "text-muted-foreground hover:text-foreground border border-transparent"
                )}
              >
                {label}
              </button>
            ))}
          </div>

          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-expanded={open}
            aria-label={open ? "Collapse DNS records" : "Expand DNS records"}
            onClick={() => setOpen((prev) => !prev)}
            className="size-8 rounded-lg border-border bg-card text-muted-foreground hover:text-foreground"
          >
            <ChevronDown
              className={cn("size-4 transition-transform duration-150", open && "rotate-180")}
              aria-hidden="true"
            />
          </Button>
        </div>
      </div>

      <div
        role="status"
        className={copyFeedback && !copyFeedback.key ? "text-xs text-foreground" : "sr-only"}
      >
        {copyFeedback?.message}
      </div>

      {open && (
        <div className="overflow-hidden rounded-lg border border-border bg-card">
          {filteredRecords.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-muted-foreground">
              No {filter} DNS records for this domain.
            </div>
          ) : (
            <>
              {/* Desktop 6-column table */}
              <div className="hidden lg:block overflow-x-auto">
                <Table className="table-fixed text-xs">
                  <caption className="sr-only">DNS records for {domain}</caption>
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead scope="col" className="w-20">Type</TableHead>
                      <TableHead scope="col" className="w-[24%]">Host / Name</TableHead>
                      <TableHead scope="col">Value</TableHead>
                      <TableHead scope="col" className="w-20">TTL</TableHead>
                      <TableHead scope="col" className="w-20">Priority</TableHead>
                      <TableHead scope="col" className="w-28 text-right">Status</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredRecords.map((record) => (
                      <TableRow key={record.id}>
                        <TableCell className="align-top">
                          <span className="inline-flex items-center rounded border border-border bg-muted/60 px-2 py-0.5 font-mono text-[11px] font-semibold text-foreground">
                            {record.type}
                          </span>
                        </TableCell>
                        <TableCell className="align-top">
                          <CopyableDnsValue
                            value={record.name}
                            field="Name"
                            record={record}
                            copiedKey={copyFeedback?.key}
                            onCopyFeedback={setCopyFeedback}
                          />
                        </TableCell>
                        <TableCell className="align-top">
                          <CopyableDnsValue
                            value={record.content}
                            field="Value"
                            record={record}
                            copiedKey={copyFeedback?.key}
                            onCopyFeedback={setCopyFeedback}
                          />
                        </TableCell>
                        <TableCell className="align-top font-mono tabular-nums text-muted-foreground">
                          Auto
                        </TableCell>
                        <TableCell className="align-top font-mono tabular-nums text-foreground">
                          {record.priority ?? "—"}
                        </TableCell>
                        <TableCell className="align-top text-right">
                          <DnsStatusPill record={record} />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              {/* Mobile card stack */}
              <ul aria-label={`DNS records for ${domain}`} className="divide-y divide-border lg:hidden">
                {filteredRecords.map((record) => (
                  <li key={record.id} className="p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="inline-flex items-center rounded border border-border bg-muted/60 px-2 py-0.5 font-mono text-[11px] font-semibold text-foreground">
                          {record.type}
                        </span>
                        {record.priority !== undefined && record.priority !== null && (
                          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                            Priority {record.priority}
                          </span>
                        )}
                      </div>
                      <DnsStatusPill record={record} />
                    </div>
                    <dl className="space-y-2 text-xs">
                      <div className="space-y-1">
                        <dt className="text-[11px] font-medium text-muted-foreground">Host / Name</dt>
                        <dd>
                          <CopyableDnsValue
                            value={record.name}
                            field="Name"
                            record={record}
                            copiedKey={copyFeedback?.key}
                            onCopyFeedback={setCopyFeedback}
                          />
                        </dd>
                      </div>
                      <div className="space-y-1">
                        <dt className="text-[11px] font-medium text-muted-foreground">Value</dt>
                        <dd>
                          <CopyableDnsValue
                            value={record.content}
                            field="Value"
                            record={record}
                            copiedKey={copyFeedback?.key}
                            onCopyFeedback={setCopyFeedback}
                          />
                        </dd>
                      </div>
                    </dl>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  )
}

function DnsStatusPill({ record }: { record: MailRequiredDnsRecord }) {
  if (record.verified) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">
        Verified
      </span>
    )
  }
  if (record.required === false) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground">
        Optional
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800 dark:text-amber-300">
      Pending
    </span>
  )
}

function CopyableDnsValue({
  value,
  field,
  record,
  copiedKey,
  onCopyFeedback,
}: {
  value: string
  field: "Name" | "Value"
  record: MailRequiredDnsRecord
  copiedKey?: string
  onCopyFeedback: (feedback: { key?: string; message: string }) => void
}) {
  const key = `${record.id}-${field}`
  const copied = copiedKey === key

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value)
      onCopyFeedback({ key, message: `${field} copied` })
    } catch {
      onCopyFeedback({ message: "Clipboard unavailable. Select the text to copy it manually." })
    }
  }

  return (
    <div className="flex items-start gap-1.5">
      <code className="min-w-0 flex-1 select-all font-mono text-xs text-foreground [overflow-wrap:anywhere]">
        {value}
      </code>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="-my-1 size-7 shrink-0 text-muted-foreground hover:text-foreground"
        aria-label={`Copy ${field.toLowerCase()} for ${record.type} record ${record.name}`}
        onClick={copy}
      >
        {copied ? (
          <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
        ) : (
          <Copy className="size-3.5" aria-hidden="true" />
        )}
      </Button>
    </div>
  )
}

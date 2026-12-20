"use client"

import {MailProtection} from './mail-protection'
import { useState } from "react"
import { useUser } from "@/firebase"
import { reviewIncident, searchMailTrace } from "@/app/actions/mail-trace"
import { outcomes, channels } from "@/lib/mail-event-options"
import type { Source } from "@/lib/mail-trace"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

type Page = Awaited<ReturnType<typeof searchMailTrace>>

export function MailLogs({ orgId, pro }: { orgId: string; pro: boolean }) {
  const { user } = useUser()
  const [source, setSource] = useState<Source>("events")
  const [channel, setChannel] = useState("")
  const [status, setStatus] = useState("")
  const [start, setStart] = useState("")
  const [end, setEnd] = useState("")
  const [days, setDays] = useState(1)
  const [term, setTerm] = useState("")
  const [page, setPage] = useState<Page>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)

  async function search(cursor?: Page["cursor"], query = term, reset = false) {
    if (!user || busy) return
    setBusy(true)
    setError(false)
    try {
      const result = await searchMailTrace(await user.getIdToken(), orgId, source, query, reset ? 7 : days, cursor,
        !reset && source === "events" ? { channel, status, start: start && new Date(start).toISOString(),
          end: end && new Date(new Date(end).getTime() + 59999).toISOString() } : undefined)
      setPage(result)
    } catch {
      setPage(undefined)
      setError(true)
    } finally {
      setBusy(false)
    }
  }

  async function review(id:string,status:"Resolved"|"Dismissed") {
    if(!user||busy) return
    setBusy(true)
    try {
      await reviewIncident(await user.getIdToken(),orgId,id,status)
      setPage(prev=>prev && {...prev,rows:prev.rows.map(row=>row.id===id?{...row,status}:row)})
    } catch { setError(true) } finally { setBusy(false) }
  }

  function showTrace(id: string) {
    setDays(7); setChannel(""); setStatus(""); setStart(""); setEnd(""); setTerm(id)
    void search(undefined, id, true)
  }

  return <section className="space-y-4">
    <p className="text-sm text-muted-foreground">
      {source === "events" ? "Search by sender, visible recipient, message ID, trace ID, channel or status. Events appear newest first. Remote acceptance does not confirm inbox placement."
        : source === "outbound" ? "Search outgoing submissions. Remote acceptance does not confirm inbox placement. Blind recipients and older recipient lists are hidden."
        : source === "security" ? "Search sign-ins, DNS changes and reported messages. Search Open for incidents awaiting review." : source === "audit" ? "Review administrative activity by actor or action." : "Review filter decisions without opening messages."}
    </p>
    {source==="security" && <MailProtection key={orgId} orgId={orgId}/>}
    <form onSubmit={event => { event.preventDefault(); void search() }}>
      <fieldset disabled={busy} className="flex flex-wrap gap-2" onChange={() => { setPage(undefined); setError(false) }}>
        <select aria-label="Log type" className="rounded-md border bg-background p-2 text-sm" value={source} onChange={e => setSource(e.target.value as Source)}>
          <option value="security">Security incidents and sign-ins</option>
          <option value="events">Delivery events</option>
          <option value="outbound">Outbound submissions</option>
          {pro && <option value="quarantine">Quarantine</option>}
          {pro && <option value="audit">Audit</option>}
        </select>
        <Input className="min-w-48 flex-1" aria-label="Exact address, status or record ID" placeholder="Address, status or ID" value={term} maxLength={320} onChange={e => setTerm(e.target.value)} />
        <select aria-label="Time range" className="rounded-md border bg-background p-2 text-sm" value={days} onChange={e => setDays(Number(e.target.value))}>
          <option value={1}>Last 24 hours</option><option value={3}>Last 3 days</option><option value={7}>Last 7 days</option>
        </select>
        {source === "events" && <>
          <select aria-label="Channel" className="rounded-md border bg-background p-2 text-sm" value={channel} onChange={e => setChannel(e.target.value)}>
            <option value="">All channels</option>{channels.map(c => <option key={c}>{c}</option>)}
          </select>
          <select aria-label="Event status" className="rounded-md border bg-background p-2 text-sm" value={status} onChange={e => setStatus(e.target.value)}>
            <option value="">All statuses</option>{outcomes.map(s => <option key={s}>{s}</option>)}
          </select>
          <label className="text-sm">From (local)<Input type="datetime-local" max={end} value={start} onChange={e => setStart(e.target.value)} /></label>
          <label className="text-sm">Through (local)<Input type="datetime-local" min={start} value={end} onChange={e => setEnd(e.target.value)} /></label>
        </>}
        <Button type="submit" disabled={busy || !user}>{busy ? "Searching…" : "Search logs"}</Button>
      </fieldset>
    </form>
    {source === "events" && <Button variant="ghost" size="sm" disabled={busy} onClick={() => showTrace("")}>Reset and show all seven days</Button>}
    {error && <p role="alert">Search unavailable. Check your permissions or retry in a minute.</p>}
    {page && <div aria-live="polite" className="divide-y rounded-xl border text-sm">
      {!page.rows.length && <p className="p-4">{page.cursor ? "No matches in this batch. Search older records to continue." : "No matching records in this batch."}</p>}
      {page.rows.map(row => <details key={row.eventKey || row.id} className="p-4">
        <summary className="cursor-pointer break-all">
          <span className="font-semibold">{row.status}</span> · {row.sender} · {new Date(row.at).toLocaleString()}
        </summary>
        <p className="my-3 break-all text-muted-foreground">{row.channel} · {row.id}</p>
        {row.evidence?.length ? <dl className="my-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
          {row.evidence.map(([label, value]) => <div className="contents" key={label}><dt className="text-muted-foreground">{label}</dt><dd className="break-all font-mono">{value}</dd></div>)}
        </dl> : null}
        {row.recipients.map(r => <div className="mt-2 break-all" key={r.address}>
          {r.address} · {r.status}
          {r.events.map((event, i) => <p key={i} className="text-muted-foreground">{new Date(event.at).toLocaleString()} · {event.label}</p>)}
        </div>)}
        {source==="security" && row.status==="Open" && <div className="flex gap-2">
          <Button disabled={busy} size="sm" onClick={()=>review(row.id,"Resolved")}>Resolve incident</Button>
          <Button disabled={busy} size="sm" variant="outline" onClick={()=>review(row.id,"Dismissed")}>Dismiss</Button>
        </div>}
        {row.eventKey && <Button className="mt-3" variant="outline" size="sm" disabled={busy}
          onClick={() => { showTrace(row.id) }}>Show trace</Button>}
      </details>)}
    </div>}
    {page?.cursor && <Button variant="outline" disabled={busy} onClick={() => search(page.cursor)}>Search older records</Button>}
  </section>
}

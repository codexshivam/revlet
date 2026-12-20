"use client"
import {useState} from 'react'
import {useUser} from '@/firebase'
import {readProtection,saveProtection} from '@/app/actions/mail-protection'
import {StepUpMfaDialog} from '@/components/security/step-up-mfa-dialog'
import {Button} from '@/components/ui/button'
import {Input} from '@/components/ui/input'

const fields = {
  deny:'Block addresses or domains',allow:'Recognize sender addresses',gateways:'Recognize gateway IP addresses',
  protectedNames:'Protect employee, executive and group names',forwards:'Approved external forwarding addresses'
}
export function MailProtection({orgId}:{orgId:string}) {
  const {user}=useUser()
  const [state,setState]=useState<Awaited<ReturnType<typeof readProtection>>>()
  const [busy,setBusy]=useState(false)
  const [confirm,setConfirm]=useState(false)
  const [message,setMessage]=useState('')
  async function load() {
    if(!user)return
    setBusy(true)
    try {setState(await readProtection(await user.getIdToken(),orgId));setMessage('')}
    catch {setMessage('Organization-wide security administrator access is required.')}
    finally {setBusy(false)}
  }
  async function save(step:string) {
    if(!user||!state)return
    setConfirm(false);setBusy(true)
    try {
      const settings={...state.settings}
      for(const key of Object.keys(fields) as (keyof typeof fields)[])
        settings[key]=[...new Set(settings[key].map(v=>v.trim()).filter(Boolean))]
      await saveProtection(await user.getIdToken(),orgId,settings,state.revision,step)
      setState(undefined);setMessage('Mail protection updated.')
    } catch {setMessage('Could not complete the update. Check the entries and reload to review routing changes.')}
    finally {setBusy(false)}
  }
  return <section className="space-y-3 rounded-xl border p-4 text-sm">
    <Button disabled={busy} variant="outline" onClick={load}>{state?'Reload settings':'Manage mail protection'}</Button>
    {message && <p role="status">{message}</p>}
    {state && <fieldset disabled={busy} className="space-y-3">
      <p>Enter one value per line. Blocks take priority. Recognized senders and gateways remain subject to all checks. Removing a forwarding exception also removes that recipient from affected groups.</p>
      <div className="grid gap-4 md:grid-cols-2">{(Object.keys(fields) as (keyof typeof fields)[]).map(key=>
        <label key={key}>{fields[key]}<textarea className="mt-1 block w-full rounded border bg-background p-2" rows={3} value={state.settings[key].join('\n')}
          onChange={e=>setState({...state,settings:{...state.settings,[key]:e.target.value.split('\n')}})}/></label>)}
      <label>Recipient limit per mailbox per UTC minute (0 disables)
        <Input type="number" min={0} max={10000} value={state.settings.burst} onChange={e=>setState({...state,settings:{...state.settings,burst:e.target.valueAsNumber}})}/></label></div>
      <label className="flex gap-2"><input type="checkbox" checked={state.settings.paused} onChange={e=>setState({...state,settings:{...state.settings,paused:e.target.checked}})}/>Pause outbound mail for this organization</label>
      <p>External group destinations</p>{state.routes.length?state.routes.map(v=><p className="break-all" key={v}>{v}</p>):<p>None</p>}
      <Button onClick={()=>setConfirm(true)}>Review and save</Button>
    </fieldset>}
    <StepUpMfaDialog open={confirm} onOpenChange={setConfirm} actionLabel="Update protection and forwarding" onVerified={save}/>
  </section>
}

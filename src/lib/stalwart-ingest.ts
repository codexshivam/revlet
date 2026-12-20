import {createHash} from 'node:crypto';
import {eventSchema, retentionMs} from './mail-events';

// Stalwart 1.1 encodes numeric JMAP identifiers with its own base32 alphabet.
// Email IDs contain a thread prefix followed by the 32-bit document number.
const alphabet='abcdefghijklmnopqrstuvwxyz792013';
function accountNumber(value:unknown) {
  if (typeof value==='string' && /^\d{1,10}$/.test(value)) value=Number(value);
  return typeof value==='number' && Number.isInteger(value) && value>=0 && value<=0xffffffff ? value : null;
}
export function accountName(n:number) {
  let text='';
  do { text=alphabet[n%32]+text; n=Math.floor(n/32); } while(n>0);
  return text;
}
export function matchesDocument(id:string,expected:number) {
  if (!/^[a-z790213]{1,13}$/.test(id)) return false;
  let doc=0;
  for(const c of id) doc=(doc*32+alphabet.indexOf(c))>>>0;
  return doc===expected;
}
export function ingestReference(raw:any,now=Date.now()) {
  if (!['message-ingest.ham','message-ingest.spam'].includes(raw?.type)) return null;
  const at=Date.parse(raw.createdAt);
  const data=raw.data;
  const account=accountNumber(data?.accountId), document=accountNumber(data?.documentId);
  if (account===null || document===null || !Number.isFinite(at) || at<=now-retentionMs || at>now+300000) return null;
  const accountId=accountName(account);
  const traceId=createHash('sha256').update(JSON.stringify([accountId,document,at])).digest('hex');
  return {accountId,document,at:new Date(at).toISOString(),traceId,spam:raw.type==='message-ingest.spam'};
}

export function localEvidence(ref:NonNullable<ReturnType<typeof ingestReference>>,address:string,message:any) {
  if (!message || !matchesDocument(message.id,ref.document) ||
    ![...(message.to||[]),...(message.cc||[])].some(v=>v?.email?.toLowerCase()===address)) return null;
  const received=Date.parse(message.receivedAt);
  if (!Number.isFinite(received) || Math.abs(received-Date.parse(ref.at))>300000) return null;
  const id=eventSchema.shape.messageId.safeParse(message.messageId?.[0]?.replace(/^<|>$/g,''));
  const sender=eventSchema.shape.sender.safeParse(message.from?.[0]?.email);
  if (!sender.success) return null;
  return eventSchema.parse({traceId:ref.traceId,eventId:'local',at:ref.at,sender:sender.data,recipients:[address],
    channel:'Local delivery',status:'Delivered locally',...(id.success && id.data ? {messageId:id.data}:{}),
    ...(ref.spam?{scan:'spam'}:{})});
}

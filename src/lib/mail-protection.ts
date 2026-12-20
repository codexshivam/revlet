import {z} from 'zod';
import {isIP} from 'node:net';

const domain=/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const address=z.string().trim().toLowerCase().max(254).email();
const source=z.union([address,z.string().trim().toLowerCase().regex(domain)]);
export const rules=z.object({
  deny:z.array(source).max(200),
  allow:z.array(address).max(200),
  gateways:z.array(z.string().trim().refine(v=>!!isIP(v))).max(50),
  protectedNames:z.array(z.string().trim().min(2).max(96)).max(200),
  forwards:z.array(address).max(100),
  burst:z.number().int().min(0).max(10000),
  paused:z.boolean(),
}).strict();
export type Protection=z.infer<typeof rules>;
function canonical(s:string) {
  return s.normalize('NFKC').toLowerCase().replace(/[\p{Cf}\s]+/gu,'');
}
function similar(a:string,b:string) {
  if (!a || !b || Math.abs(a.length-b.length)>1 || a===b || b.length<6) return false;
  if (a.length>b.length) [a,b]=[b,a];
  let i=0;
  while (i<a.length && a[i]===b[i]) i++;
  return a.slice(i+(a.length===b.length?1:0))===b.slice(i+1);
}
export function evaluateInbound(p:Protection, domain:string, envelope:string, from:string, name:string,ip:string) {
  const senders=[envelope,from].map(v=>v.trim().toLowerCase()).filter(v=>v.includes('@'));
  const blocked=senders.some(v=>p.deny.includes(v) || p.deny.includes(v.split('@')[1]));
  const claimed=from.trim().toLowerCase();
  const claimedDomain=claimed.split('@')[1];
  const gateway=p.gateways.includes(ip);
  const listed=p.allow.includes(claimed);
  const reason=blocked?'Blocked sender':
    claimedDomain===domain && envelope.split('@')[1]!==domain ? 'Own-domain sender mismatch':
    claimedDomain!==domain && name && p.protectedNames.some(n=>canonical(n)===canonical(name))?'Protected name mismatch':
    similar(claimedDomain,domain)?'Similar sender domain':null;
  // The upstream mailbox scanner and authentication policies must still run.
  return {blocked,reason,gateway,listed};
}

export function burstState(previous:any,now:number,recipients:number,limit:number) {
  const minute=Math.floor(now/60000);
  const count=(previous?.minute===minute ? Number(previous.count)||0 : 0)+recipients;
  return {minute,count,exceeded:limit>0 && count>limit};
}

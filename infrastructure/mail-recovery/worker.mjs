// Private scheduler service. There is no public route, delete operation or decryption credential.
const bytes = new TextEncoder();
function base64(data) { return btoa(String.fromCharCode(...new Uint8Array(data))); }
const chunkSize = 4 * 1024 * 1024;
export async function capture(env, run = crypto.randomUUID(), pageLimit = 250) {
  const prefix = 'mail-recovery/' + run + '/';
  const rsa = await crypto.subtle.importKey('spki', Uint8Array.from(atob(env.PUBLIC_KEY), c=>c.charCodeAt(0)),
    {name:'RSA-OAEP',hash:'SHA-256'}, false, ['wrapKey']);
  const key = await crypto.subtle.generateKey({name:'AES-GCM', length:256}, true, ['encrypt']);
  const wrapped = base64(await crypto.subtle.wrapKey('raw', key, rsa, {name:'RSA-OAEP'}));
  async function put(name, data) {
    const hash = await crypto.subtle.digest('SHA-256',data);
    const result = await env.VAULT.put(prefix + name, data, {onlyIf:{etagDoesNotMatch:'*'}, sha256:hash});
    if (!result || result.size !== data.byteLength) throw Error('Incomplete backup');
  }
  async function save(name, plain) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:bytes.encode(prefix+name)},key,plain);
    const data = new Uint8Array(12+cipher.byteLength);
    data.set(iv); data.set(new Uint8Array(cipher),12);
    await put(name,data);
  }
  const entries = [];
  let cursor, total = 0, parts = 0;
  const started = new Date().toISOString();
  do {
    const page = await env.SOURCE.list({cursor,limit:pageLimit});
    for (const item of page.objects) {
      const first = parts;
      for (let offset=0; offset<item.size; offset+=chunkSize) {
        const length = Math.min(chunkSize,item.size-offset);
        const obj = await env.SOURCE.get(item.key,{onlyIf:{etagMatches:item.etag},range:{offset,length}});
        if (!obj?.body || obj.etag !== item.etag) throw Error('Source changed during capture');
        const raw = await obj.arrayBuffer();
        if (raw.byteLength !== length) throw Error('Truncated source');
        await save(String(parts++),raw);
      }
      entries.push({key:item.key,etag:item.etag,size:item.size,first,end:parts});
      total += item.size;
    }
    cursor = page.truncated ? page.cursor : undefined;
    if (page.truncated && !cursor) throw Error('Incomplete listing');
  } while(cursor);
  if (!entries.length) throw Error('Empty source');
  await save('manifest',bytes.encode(JSON.stringify({run,started,entries,total})));
  // Only this last object marks a completed generation.
  await put('complete.json',bytes.encode(JSON.stringify({version:1,run,wrapped,keyId:env.KEY_ID,started,parts,total,count:entries.length})));
  return {run,parts,total,count:entries.length};
}
// Keep work bounded on the free plan. Each segment is independently authenticated.
export async function tick(env, now = Date.now()) {
  const day = new Date(now - (18*60+45)*60000).toISOString().slice(0,10);
  const prefix = 'mail-recovery/daily/' + day + '/';
  const progressKey = 'mail-recovery-progress/current.json';
  const previous = await env.VAULT.get(progressKey);
  const state = previous ? await previous.json() : {};
  if (state.day === day && state.done) return {done:true};
  const cursor = state.day === day ? state.cursor : undefined;
  const page = await env.SOURCE.list({cursor,limit:8});
  if (!page.objects.length || (page.truncated && !page.cursor)) throw Error('Incomplete source page');
  const segment = await capture({...env,SOURCE:{
    list:async()=>({objects:page.objects,truncated:false}),
    get:(key,options)=>env.SOURCE.get(key,options),
  }});
  const runs = [...(state.day === day ? state.runs : []),segment];
  const done = !page.truncated;
  if (done) {
    const key = prefix+'complete.json';
    const receipt = await env.VAULT.put(key, JSON.stringify({day,runs}), {onlyIf:{etagDoesNotMatch:'*'}});
    if (!receipt && !await env.VAULT.head(key)) throw Error('Cannot publish receipt');
  }
  const progress = await env.VAULT.put(progressKey,JSON.stringify({day,runs,done,cursor:page.cursor}),
    {onlyIf:previous ? {etagMatches:previous.etag} : {etagDoesNotMatch:'*'}});
  if (!progress) throw Error('Concurrent backup');
  return {done,segments:runs.length};
}
export default {
  async fetch(request,env) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/tick') return new Response(null,{status:404});
    return Response.json(await tick(env));
  },
};

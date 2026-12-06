interface TransferEnv {
  WEBMAIL_URL: string;
  STALWART_URL: string;
  STALWART_ADMIN_USER?: string;
  STALWART_ADMIN_TOKEN?: string;
  REVLET_MAIL_TRANSFER_SECRET?: string;
}

function decode(value: string) {
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
}

async function verifyTicket(token: string, secret: string) {
  if (token.length > 4096 || !/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/.test(token)) return null;
  try {
    const [claims, signature] = token.split('.');
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    if (!(await crypto.subtle.verify('HMAC', key, decode(signature), encoder.encode(claims)))) return null;
    const ticket = JSON.parse(new TextDecoder().decode(decode(claims)));
    if (!Number.isSafeInteger(ticket.expires) || ticket.expires < Date.now() ||
        typeof ticket.name !== 'string' || !/^[a-zA-Z0-9._:-]{1,256}$/.test(ticket.accountId) ||
        !/^[0-9a-f-]{36}$/i.test(ticket.nonce)) return null;
    return ticket;
  } catch {
    return null;
  }
}

export async function handleMailTransfer(request: Request, env: TransferEnv) {
  const origin = new URL(env.WEBMAIL_URL).origin;
  const senderOrigin = request.headers.get('Origin');
  const cors = senderOrigin === origin ? {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, content-type',
    Vary: 'Origin',
  } : {};
  const json = (data: object, status: number) => Response.json(data, {
    status, headers: { ...cors, 'Cache-Control': 'no-store' },
  });
  if (request.method === 'OPTIONS') {
    return senderOrigin === origin ? new Response(null, { status: 204, headers: cors }) : json({ ok: false }, 403);
  }
  const secret = env.REVLET_MAIL_TRANSFER_SECRET;
  if (!secret || !env.STALWART_ADMIN_USER || !env.STALWART_ADMIN_TOKEN) {
    return json({ ok: false, error: 'Mail transfer is unavailable.' }, 503);
  }

  if (request.method !== 'GET') return json({ ok: false, error: 'Use the validated attachment upload endpoint.' }, 405);
  const token = new URL(request.url).searchParams.get('ticket') || '';
  const ticket = await verifyTicket(token, secret);
  if (!ticket || ticket.operation !== 'download') {
    return json({ ok: false, error: 'Mail transfer authorization expired or invalid.' }, 403);
  }
  const provider = new URL(env.STALWART_URL);
  if (provider.protocol !== 'https:') return json({ ok: false }, 503);
  const auth = `Basic ${btoa(`${env.STALWART_ADMIN_USER}:${env.STALWART_ADMIN_TOKEN}`)}`;
  const segment = (value: string) => encodeURIComponent(value);
  if (!/^[a-zA-Z0-9._:-]{1,256}$/.test(ticket.blobId)) return json({ ok: false }, 400);
  provider.pathname = `/jmap/download/${segment(ticket.accountId)}/${segment(ticket.blobId)}/${segment(ticket.name)}`;
  const type = ticket.type === 'message/rfc822' ? ticket.type : 'application/octet-stream';
  provider.searchParams.set('accept', type);
  try {
    const response = await fetch(provider, { redirect: 'error', signal: AbortSignal.timeout(90000), headers: { Authorization: auth } });
    if (!response.ok || !response.body) return json({ ok: false, error: 'Attachment unavailable.' }, response.status === 404 ? 404 : 502);
    return new Response(response.body, {
      headers: {
        ...cors,
        'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store',
        'Referrer-Policy': 'no-referrer',
        'Content-Disposition': `attachment; filename*=UTF-8''${segment(ticket.name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`)}`,
      },
    });
  } catch {
    return json({ ok: false, error: 'Attachment unavailable.' }, 502);
  }
}

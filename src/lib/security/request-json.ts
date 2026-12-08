import { NextResponse } from 'next/server';

export type BoundedJson =
  | { ok: true; data: unknown }
  | { ok: false; response: NextResponse };

export async function readBoundedJson(request: Request, maxBytes: number): Promise<BoundedJson> {
  const fail = (status: 400 | 413 | 415, error: string): BoundedJson => ({
    ok: false,
    response: NextResponse.json({ ok: false, error }, { status }),
  });

  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return fail(415, 'Expected an application/json request.');
  }
  const length = request.headers.get('content-length');
  if (length !== null) {
    if (!/^\d+$/.test(length)) return fail(400, 'Invalid request length.');
    if (Number(length) > maxBytes) return fail(413, 'Request body is too large.');
  }
  if (!request.body) return fail(400, 'Invalid JSON request.');
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let content = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        void reader.cancel().catch(() => {});
        return fail(413, 'Request body is too large.');
      }
      content += decoder.decode(value, { stream: true });
    }
    return { ok: true, data: JSON.parse(content + decoder.decode()) as unknown };
  } catch {
    return fail(400, 'Invalid JSON request.');
  } finally {
    reader.releaseLock();
  }
}

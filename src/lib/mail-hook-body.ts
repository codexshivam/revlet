export async function readMailHookBody(req: Request, limit: number): Promise<
  { ok: true; body: Buffer } | { ok: false; status: 400 | 413 }
> {
  if (Number(req.headers.get('content-length')) > limit) return { ok: false, status: 413 };
  if (!req.body) return { ok: false, status: 400 };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413 };
      }
      chunks.push(chunk.value);
    }
    return bytes ? { ok: true, body: Buffer.concat(chunks, bytes) } : { ok: false, status: 400 };
  } catch {
    return { ok: false, status: 400 };
  } finally {
    reader.releaseLock();
  }
}

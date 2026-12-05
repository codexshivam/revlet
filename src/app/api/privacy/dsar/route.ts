import { NextRequest, NextResponse } from 'next/server';
import { createPrivacyRequest } from '@/app/actions/privacy-requests';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const { type, requesterEmail, turnstileToken } = body;

    if (!type || !requesterEmail) {
      return NextResponse.json(
        { ok: false, error: 'Request type and email are required.' },
        { status: 400 }
      );
    }

    const clientIp =
      req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      req.headers.get('x-real-ip')?.trim() ||
      'unknown';

    const result = await createPrivacyRequest({
      type,
      requesterEmail,
      turnstileToken,
      clientIp,
    });

    if (!result.success) {
      const status = result.retryAfterSec ? 429 : 400;
      return NextResponse.json({ ok: false, error: result.error }, { status });
    }

    return NextResponse.json({ ok: true, data: result.data });
  } catch {
    return NextResponse.json(
      { ok: false, error: 'Failed to submit request.' },
      { status: 500 }
    );
  }
}

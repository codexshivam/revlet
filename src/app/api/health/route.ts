import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

let lastReadinessOkAt = 0;
const READINESS_CACHE_MS = 10_000;

/**
 * High-performance 24/7 Health Check API
 * - Default: fast process liveness probe
 * - ?readiness=1: verifies live Firestore connectivity (cached 10s, returns 503 if unavailable)
 */
export async function GET(req: NextRequest) {
  try {
    const checkReadiness = req.nextUrl.searchParams.get('readiness') === '1';
    if (checkReadiness) {
      const now = Date.now();
      if (now - lastReadinessOkAt > READINESS_CACHE_MS) {
        await adminDb.collection('system').doc('schedulerState').get();
        lastReadinessOkAt = now;
      }
    }

    return NextResponse.json(
      {
        status: 'healthy',
        ...(checkReadiness ? { readiness: 'ok' } : {}),
        timestamp: new Date().toISOString(),
      },
      {
        status: 200,
        headers: {
          'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
          'Content-Type': 'application/json',
        },
      }
    );
  } catch {
    lastReadinessOkAt = 0;
    return NextResponse.json(
      {
        status: 'unhealthy',
        timestamp: new Date().toISOString(),
      },
      {
        status: 503,
        headers: {
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        },
      }
    );
  }
}

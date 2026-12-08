import type { DecodedIdToken } from 'firebase-admin/auth';
import type { DocumentReference } from 'firebase-admin/firestore';
import type { NextRequest } from 'next/server';
import type { z } from 'zod';
import type { mfaRequestSchema } from './mfa-request';

export interface MfaActionContext {
  req: NextRequest;
  body: z.infer<typeof mfaRequestSchema>;
  decoded: DecodedIdToken;
  uid: string;
  email: string;
  userRef: DocumentReference;
  privRef: DocumentReference;
}

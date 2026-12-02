'use client';

import { useEffect } from 'react';
import { errorEmitter } from '@/firebase/error-emitter';
import { reportCrashException } from '@/firebase/telemetry';
import { toast } from '@/hooks/use-toast';

export function FirebaseErrorListener() {
  useEffect(() => {
    const handlePermissionError = (error: any) => {
      reportCrashException(error, {
        fatal: false,
        component: 'FirebaseErrorListener',
        extra: {
          kind: 'firestore-permission-denied',
          path: typeof error?.context?.path === 'string' ? error.context.path : undefined,
          operation: typeof error?.context?.operation === 'string' ? error.context.operation : undefined,
        },
      });
      toast({
        variant: "destructive",
        title: "Permission Required",
        description: "You do not have permission to perform this action. Please contact your organization administrator.",
      });
    };

    errorEmitter.on('permission-error', handlePermissionError);
    return () => {
      errorEmitter.off('permission-error', handlePermissionError);
    };
  }, []);

  return null;
}

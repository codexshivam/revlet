import { log } from '@/lib/observability/logger';
import { applicationDefault, initializeApp, getApps, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { loadEnvConfig } from '@next/env';
import * as fs from 'fs';

if (!process.env.FIREBASE_SERVICE_ACCOUNT_KEY && !process.env.FIREBASE_PRIVATE_KEY) {
  try {
    loadEnvConfig(process.cwd());
  } catch {
    // Ignore env loading errors in edge/restricted runtimes
  }
}

const serviceAccountKey = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
const googleAppCredsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
const firebaseClientEmail = process.env.FIREBASE_CLIENT_EMAIL;
const firebasePrivateKey = process.env.FIREBASE_PRIVATE_KEY;
const adminProject = process.env.FIREBASE_PROJECT_ID?.trim();
const clientProject = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID?.trim();
if (adminProject && clientProject && adminProject !== clientProject) {
  throw new Error('Firebase Admin and the Revlet client must target the same project.');
}
const configuredProject = adminProject || clientProject;
const firebaseProjectId = configuredProject || 'revlet';

const defaultApp = getApps().find(existing => existing.name === '[DEFAULT]');
const devAppName = 'revlet-without-admin-credentials';
const supportsManagedCredentials = Boolean(process.env.K_SERVICE || process.env.FIREBASE_CONFIG) && !googleAppCredsPath;
let app = defaultApp;
let initializedWithCredentials = Boolean(defaultApp);

if (!app) {
  if (serviceAccountKey) {
    try {
      // Support both raw JSON and base64 encoded
      const cleaned = serviceAccountKey.trim().replace(/^["']|["']$/g, '');
      let jsonStr;
      
      try {
        JSON.parse(cleaned);
        jsonStr = cleaned;
      } catch {
        jsonStr = Buffer.from(cleaned, 'base64').toString('utf-8');
      }

      const credentials = JSON.parse(jsonStr);
      app = initializeApp({
        credential: cert(credentials),
        projectId: configuredProject || credentials.project_id || firebaseProjectId,
      });
      initializedWithCredentials = true;
    } catch {
      log('warn', "Could not parse FIREBASE_SERVICE_ACCOUNT_KEY, trying fallback credentials", { action: 'admin' });
    }
  }

  if (!app && googleAppCredsPath && fs.existsSync(googleAppCredsPath)) {
    try {
      const credentials = JSON.parse(fs.readFileSync(googleAppCredsPath, 'utf-8'));
      app = initializeApp({
        credential: cert(credentials),
        projectId: configuredProject || credentials.project_id || firebaseProjectId,
      });
      initializedWithCredentials = true;
    } catch {
      log('warn', "Could not initialize Firebase Admin from GOOGLE_APPLICATION_CREDENTIALS", { action: 'admin' });
    }
  }

  // If not initialized via service account key, check for individual credentials
  if (!app && firebaseClientEmail && firebasePrivateKey && firebaseProjectId) {
    try {
      const formattedKey = firebasePrivateKey.replace(/\\n/g, '\n').replace(/^["']|["']$/g, '');
      app = initializeApp({
        credential: cert({
          projectId: firebaseProjectId,
          clientEmail: firebaseClientEmail,
          privateKey: formattedKey,
        })
      });
      initializedWithCredentials = true;
    } catch {
      log('warn', "Could not initialize Firebase Admin with individual credentials, trying ADC", { action: 'admin' });
    }
  }

  if (!app && supportsManagedCredentials) {
    app = initializeApp({ projectId: firebaseProjectId, credential: applicationDefault() });
    initializedWithCredentials = true;
  }
  if (!app) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('Firebase Admin credentials are required in production.');
    }
    app = getApps().find(existing => existing.name === devAppName) ??
      initializeApp({ projectId: firebaseProjectId }, devAppName);
  }
}
if (configuredProject && app.options.projectId !== configuredProject) {
  throw new Error('The initialized Firebase Admin app targets a different project.');
}

export const isFirebaseAdminConfigured =
  initializedWithCredentials;
export const adminAuth = getAuth(app);
export const adminDb = getFirestore(app);
try {
  adminDb.settings({ ignoreUndefinedProperties: true });
} catch {
  // Settings already frozen or initialized
}

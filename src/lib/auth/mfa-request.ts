import { z } from 'zod';

const token = z.string().max(4096).optional();
const credential = z.string().min(1).max(2048);
const binary = z.string().min(1).max(8192);
const code = z.string().min(1).max(40);

export const mfaRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('totp_setup'), stepUpToken: token }),
  z.object({ action: z.literal('totp_enable'), code, stepUpToken: token }),
  z.object({ action: z.literal('totp_disable'), code: code.optional(), stepUpToken: token }),
  z.object({ action: z.literal('passkey_register_options'), stepUpToken: token }),
  z.object({
    action: z.literal('passkey_register_verify'), stepUpToken: token,
    credentialId: credential, clientDataJSON: binary, publicKeySpki: binary,
    publicKeyAlgorithm: z.number().int(), authenticatorData: binary, label: z.string().max(256).optional(),
  }),
  z.object({ action: z.literal('passkey_remove'), credentialId: credential, stepUpToken: token }),
  z.object({ action: z.literal('passkey_assert_options') }),
  z.object({ action: z.literal('secondary_email_send'), secondaryEmail: z.string().max(254).optional(), stepUpToken: token }),
  z.object({ action: z.literal('secondary_email_remove'), stepUpToken: token }),
  z.object({ action: z.literal('secondary_email_verify'), code, stepUpToken: token }),
  z.object({
    action: z.literal('step_up_verify'),
    method: z.enum(['totp', 'passkey', 'secondary_email', 'firebase_mfa']),
    code: code.optional(), credentialId: credential.optional(), clientDataJSON: binary.optional(),
    authenticatorData: binary.optional(), signature: binary.optional(),
  }),
]);

export function mfaActionRate(action: z.infer<typeof mfaRequestSchema>['action']) {
  if (action === 'secondary_email_send') return { bucket: 'mfa-delivery', limit: 5 };
  if (action.endsWith('_verify') || action === 'totp_enable' || action === 'totp_disable') {
    return { bucket: 'mfa-verification', limit: 10 };
  }
  return { bucket: 'mfa-management', limit: 15 };
}

# Authentication rollout

- Configure valid Firebase Admin service credentials or managed credentials on the server. Production initialization fails without a credential source. Keep browser Firebase configuration separate from server credentials.
- Configure a randomly generated `TOKEN_ENCRYPTION_SECRET` of at least 32 bytes in each environment. Keep the current production key during this rollout. Legacy keys are accepted for decryption so existing encrypted records remain readable. Rotate deliberately and retain `TOKEN_ENCRYPTION_SECRET_PREVIOUS` until the associated records have been re-encrypted.
- Production now uses `__Host-revlet_mfa_session`. Existing users are prompted to verify MFA again. The cookie must stay host-only, secure, and scoped to `/`.
- Set `NEXT_PUBLIC_APP_URL` to the canonical HTTPS origin for deployments. Browser MFA mutations require that origin. Mail service endpoints continue to authenticate with the internal bearer token.
- Keep the `/api/mail/v1` payload and response format compatible with RevletMail. Add fields compatibly within v1 and coordinate breaking changes through a new API version.

Before production promotion, verify authenticator enrollment, passkeys, secondary email, sign-out, password reset, and shared-inbox access in a test organization.

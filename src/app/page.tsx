import { loadRuntimeSecret } from '@/lib/security/secret-loader';
import { MFA_SESSION_COOKIE } from '@/lib/security/mfa-cookie';
import { cookies } from "next/headers"
import { redirect } from "next/navigation"
import { verifyMfaSessionToken } from "@/lib/mfa"

export default async function RootPage() {
  await loadRuntimeSecret('MFA_SIGNING_SECRET');
  const cookieStore = await cookies()
  const verified = verifyMfaSessionToken(cookieStore.get(MFA_SESSION_COOKIE)?.value)

  if (!verified) {
    redirect("/login")
  }

  redirect("/account/home")
}

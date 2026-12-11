import { redirect } from "next/navigation"
import { mailAdminPath } from "@/lib/admin-routes"
import { emailSlugToTab } from "@/lib/org-routes"

export default async function LegacyEmailPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const { tab } = await searchParams
  redirect(mailAdminPath(emailSlugToTab(tab)))
}

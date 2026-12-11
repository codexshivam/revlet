import { redirect } from "next/navigation"

export default async function OrgRootRedirectPage({
  params,
}: {
  params: Promise<{ orgKey: string }>
}) {
  const { orgKey } = await params
  redirect(`/orgs/${encodeURIComponent(orgKey)}/overview`)
}

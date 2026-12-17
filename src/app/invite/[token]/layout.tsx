import type { Metadata } from "next"

export const metadata: Metadata = {
  title: "Workspace Invitation",
  description: "Review your invitation and join a Revlet workspace.",
  robots: { index: false, follow: false },
}

export default function InviteLayout({ children }: { children: React.ReactNode }) {
  return children
}

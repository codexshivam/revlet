import type { Metadata } from "next"

export const metadata: Metadata = {
  title: "Account Action",
  description: "Verify your email address or reset your Revlet account password.",
  robots: { index: false, follow: false },
}

export default function AuthActionLayout({ children }: { children: React.ReactNode }) {
  return children
}

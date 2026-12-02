import type { Metadata } from "next"

export const metadata: Metadata = {
  title: "Account Action",
  robots: { index: false, follow: false },
}

export default function AuthActionLayout({ children }: { children: React.ReactNode }) {
  return children
}

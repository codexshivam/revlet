export const MAIL_ADMIN_SECTIONS = {
  "/accounts": { tab: "users", title: "Email Accounts" },
  "/groups": { tab: "groups", title: "Groups" },
  "/shared-inboxes": { tab: "shared", title: "Shared Inboxes" },
  "/suspended": { tab: "suspended", title: "Paused & Suspended" },
  "/deleted": { tab: "deleted", title: "Deleted Accounts" },
  "/billing": { tab: "billing", title: "Billing" },
  "/domains": { tab: "settings", title: "Domains & Compliance" },
  "/configuration": { tab: "settings", title: "Configuration" },
} as const

export const MAIL_ADMIN_HOME = "/home"

export function mailAdminSection(pathname: string) {
  return MAIL_ADMIN_SECTIONS[pathname as keyof typeof MAIL_ADMIN_SECTIONS]
}

export function mailAdminPath(tab: string | null) {
  switch (tab) {
    case "domains":
    case "governance": return tab === "governance" ? "/domains?tab=compliance" : "/domains"
    case "routing":
    case "settings": return "/configuration"
    default: return Object.entries(MAIL_ADMIN_SECTIONS).find(([, section]) => section.tab === tab)?.[0] ?? "/accounts"
  }
}

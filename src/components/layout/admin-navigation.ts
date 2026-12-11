import { Ban, CreditCard, Globe, Inbox, LayoutDashboard, Mail, Settings, Settings2, Trash2, UserPlus, Users } from "lucide-react"
import { MAIL_ADMIN_SECTIONS } from "@/lib/admin-routes"

export const adminNavigation = [
  { href: "/home", title: "Home", icon: LayoutDashboard },
  ...([
    ["/accounts", Mail], ["/groups", Users], ["/shared-inboxes", Inbox],
    ["/suspended", Ban], ["/deleted", Trash2], ["/billing", CreditCard],
    ["/domains", Globe], ["/configuration", Settings2],
  ] as const).map(([href, icon]) => ({ href, title: MAIL_ADMIN_SECTIONS[href].title, icon })),
  { href: "/invite", title: "Invite", icon: UserPlus },
  { href: "/settings", title: "Settings", icon: Settings },
]

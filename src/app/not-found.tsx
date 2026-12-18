import type { Metadata } from "next"
import Link from "next/link"
import { Home, LifeBuoy } from "lucide-react"
import { Button } from "@/components/ui/button"
import { AuthFrame } from "@/components/layout/auth-frame"
import { buildPageMetadata, PAGE_SEO } from "@/lib/seo"

export const metadata: Metadata = buildPageMetadata(PAGE_SEO.notFound)

export default function NotFound() {
  return (
    <AuthFrame>
      <div className="w-full max-w-[460px] bg-card border border-border/80 shadow-[0_8px_30px_rgb(0,0,0,0.02)] rounded-2xl p-6 sm:p-10 space-y-6 text-center animate-in fade-in duration-300">
        <div className="space-y-2">
          <h1 className="text-2xl sm:text-3xl font-headline font-bold text-foreground tracking-tight">
            Resource Not Found
          </h1>
          <p className="text-xs sm:text-sm text-muted-foreground font-normal leading-relaxed">
            The requested infrastructure page or endpoint does not exist or has been relocated within the Revlet Platform.
          </p>
        </div>

        <div className="flex flex-col sm:flex-row gap-3 pt-2">
          <Button asChild className="flex-1 bg-primary hover:bg-primary/95 text-primary-foreground font-semibold text-xs h-10 gap-2 rounded-lg">
            <Link href="/account/home">
              <Home className="w-4 h-4" />
              Open Admin Center
            </Link>
          </Button>
          <Button asChild variant="outline" className="flex-1 border-border text-foreground hover:text-foreground hover:bg-background font-semibold text-xs h-10 gap-2 rounded-lg transition-colors group">
            <a href="https://revlet.me/contact/">
              <LifeBuoy className="w-4 h-4 text-muted-foreground group-hover:text-foreground transition-colors" />
              Contact Support
            </a>
          </Button>
        </div>
      </div>
    </AuthFrame>
  )
}

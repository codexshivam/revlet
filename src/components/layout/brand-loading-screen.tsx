import React from "react"

export function BrandLoadingScreen() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Loading Revlet Admin Center"
      className="min-h-screen h-[100dvh] w-full flex items-center justify-center bg-card px-6 select-none"
    >
      <div className="inline-flex items-center gap-3.5 sm:gap-4 motion-safe:animate-pulse">
        <img
          src="/brand/revlet-mark.svg"
          alt=""
          width={48}
          height={48}
          className="h-12 w-12 sm:h-16 sm:w-16 shrink-0 select-none dark:invert"
        />
        <span className="font-headline text-3xl sm:text-5xl font-bold tracking-tight text-foreground">
          Revlet<span className="font-medium text-muted-foreground"> Admin</span>
        </span>
      </div>
    </div>
  )
}

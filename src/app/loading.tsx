export default function Loading() {
  return (
    <div className="min-h-screen w-full flex flex-col items-center justify-center bg-background px-6 text-center select-none">
      <div className="flex flex-col items-center gap-3">
        <img
          src="/brand/revlet-mark.svg"
          alt="Revlet Admin Center"
          className="w-12 h-12 shrink-0 dark:invert"
        />
        <div className="space-y-1">
          <div className="text-xl font-semibold tracking-tight text-foreground font-headline">
            Admin Center
          </div>
          <p className="text-xs text-muted-foreground tracking-wide">
            Powered by Revlet Platform
          </p>
        </div>
      </div>
    </div>
  );
}

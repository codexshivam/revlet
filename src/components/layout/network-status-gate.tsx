"use client";

import * as React from "react";

export function NetworkStatusGate() {
  const [isOffline, setIsOffline] = React.useState(false);

  React.useEffect(() => {
    setIsOffline(!navigator.onLine);

    const handleOffline = () => setIsOffline(true);
    const handleOnline = () => setIsOffline(false);

    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);

    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, []);

  if (!isOffline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="No internet connection"
      className="fixed inset-0 z-[100] bg-background flex flex-col items-center justify-center gap-6 select-none animate-in fade-in duration-200"
    >
      <div className="relative flex items-center justify-center w-44 h-44 rounded-full bg-muted/70">
        <span
          aria-hidden="true"
          className="absolute inset-0 rounded-full border border-border/60 animate-ping [animation-duration:2.6s]"
        />
        <svg
          viewBox="0 0 120 120"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className="w-28 h-28"
          aria-hidden="true"
        >
          {/* Rounded device / frame outline */}
          <path
            d="M24 114V44C24 35.1634 31.1634 28 40 28H80C88.8366 28 96 35.1634 96 44V114"
            className="stroke-foreground/85"
            strokeWidth="4.5"
            strokeLinecap="round"
          />

          {/* 4 ascending signal bars with sequential pulse */}
          <rect
            x="37"
            y="74"
            width="8"
            height="16"
            rx="2.5"
            className="stroke-foreground/85 fill-foreground/10 animate-pulse [animation-duration:1.6s] [animation-delay:0ms]"
            strokeWidth="3.2"
          />
          <rect
            x="50"
            y="65"
            width="8"
            height="25"
            rx="2.5"
            className="stroke-foreground/85 fill-foreground/10 animate-pulse [animation-duration:1.6s] [animation-delay:200ms]"
            strokeWidth="3.2"
          />
          <rect
            x="63"
            y="56"
            width="8"
            height="34"
            rx="2.5"
            className="stroke-foreground/85 fill-foreground/10 animate-pulse [animation-duration:1.6s] [animation-delay:400ms]"
            strokeWidth="3.2"
          />
          <rect
            x="76"
            y="47"
            width="8"
            height="43"
            rx="2.5"
            className="stroke-foreground/85 fill-foreground/10 animate-pulse [animation-duration:1.6s] [animation-delay:600ms]"
            strokeWidth="3.2"
          />
        </svg>
      </div>

      <p className="text-sm font-medium tracking-tight text-muted-foreground">
        No connection
      </p>
    </div>
  );
}

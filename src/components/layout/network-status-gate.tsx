"use client";

import { useSyncExternalStore } from "react";
import { WifiOff } from "lucide-react";

function subscribe(onChange: () => void) {
  window.addEventListener("offline", onChange);
  window.addEventListener("online", onChange);
  return () => {
    window.removeEventListener("offline", onChange);
    window.removeEventListener("online", onChange);
  };
}

export function NetworkStatusGate() {
  const offline = useSyncExternalStore(subscribe, () => !navigator.onLine, () => false);
  if (!offline) return null;

  return (
    <div role="status" className="fixed inset-x-4 bottom-4 z-[100] mx-auto flex w-fit items-center gap-2 rounded-lg border border-border bg-card px-4 py-2 text-sm text-foreground shadow-sm">
      <WifiOff aria-hidden="true" className="size-4 shrink-0" />
      You’re offline. Reconnect to sync changes.
    </div>
  );
}

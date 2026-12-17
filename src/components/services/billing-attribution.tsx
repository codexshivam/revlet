import Image from 'next/image';

export function BillingAttribution() {
  return (
    <span className="inline-flex items-center gap-2 py-2 text-xs text-muted-foreground">
      <span className="-translate-y-[3px]">Managed by</span>
      <Image src="/brand/revenuecat.svg" alt="RevenueCat" width={106} height={22} unoptimized />
    </span>
  );
}

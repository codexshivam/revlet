import * as React from "react"
import { Card } from "@/components/ui/card"

export interface ServiceFeature {
  title: string
  description: string
}

interface ServiceActivationCardProps {
  domain: string
  domainIcon: React.ReactNode
  title: string
  description: string
  features: ServiceFeature[]
  rightPanel: React.ReactNode
}

export function ServiceActivationCard({
  domain,
  domainIcon,
  title,
  description,
  features,
  rightPanel,
}: ServiceActivationCardProps) {
  return (
    <Card className="bg-card border-border shadow-none rounded-xl overflow-hidden">
      <div className="flex flex-col lg:flex-row">
        {/* 65% Feature Panel */}
        <div className="w-full lg:w-[65%] bg-primary text-primary-foreground dark:bg-muted dark:text-foreground p-6 sm:p-8 flex flex-col justify-between space-y-6">
          <div className="space-y-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium opacity-80">
              {domainIcon}
              Domain: {domain}
            </span>
            <h2 className="text-xl sm:text-2xl font-semibold tracking-tight">
              {title}
            </h2>
            <p className="text-xs sm:text-sm opacity-90 leading-relaxed">
              {description}
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 text-xs">
            {features.map((f) => (
              <div key={f.title} className="space-y-1">
                <p className="font-semibold">{f.title}</p>
                <p className="opacity-85 leading-relaxed">{f.description}</p>
              </div>
            ))}
          </div>
        </div>

        {/* 35% Activation Controls */}
        <div className="w-full lg:w-[35%] p-6 bg-card border-t lg:border-t-0 lg:border-l border-border flex flex-col justify-between gap-5">
          {rightPanel}
        </div>
      </div>
    </Card>
  )
}

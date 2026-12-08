"use client"

import { Component, type ReactNode } from "react"
import { Button } from "@/components/ui/button"

export class FeatureErrorBoundary extends Component<
  { label: string; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div role="alert" className="space-y-4 rounded-panel border border-border bg-card p-6">
        <p>{this.props.label} could not be displayed.</p>
        <Button variant="outline" onClick={() => this.setState({ failed: false })}>Try again</Button>
      </div>
    )
  }
}

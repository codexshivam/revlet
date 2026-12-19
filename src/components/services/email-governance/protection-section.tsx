"use client"

import Link from "next/link"
import { useState } from "react"
import { toast } from "@/hooks/use-toast"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { saveDlpRule, deleteDlpRule, saveTransportRule, deleteTransportRule, type DlpRuleRecord, type TransportRuleRecord } from "@/app/actions/email-governance"
import { Trash2 } from "lucide-react"
import type { GovernanceSectionProps } from "./section-props"

interface MailProtectionSectionProps extends GovernanceSectionProps {
  canSecurityAdmin: boolean
  planTier: "free" | "pro"
  dlpRules: DlpRuleRecord[]
  transportRules: TransportRuleRecord[]
}

export function MailProtectionSection({ visible, user, orgId, canSecurityAdmin, planTier, dlpRules, transportRules, runWithStepUp, busy }: MailProtectionSectionProps) {
  // DLP Rule form
  const [dlpName, setDlpName] = useState("")
  const [dlpType, setDlpType] = useState<DlpRuleRecord["patternType"]>("ssn")
  const [dlpPattern, setDlpPattern] = useState("")
  const [dlpAction, setDlpAction] = useState<DlpRuleRecord["action"]>("quarantine")

  // Transport Rule form
  const [trName, setTrName] = useState("")
  const [trType, setTrType] = useState<TransportRuleRecord["ruleType"]>("append_disclaimer")
  const [trConfig, setTrConfig] = useState("")
  if (!visible) return null

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      {canSecurityAdmin && planTier !== "pro" && (
      <Card className="border-border/80 shadow-none">
        <CardHeader>
          <CardTitle className="font-medium text-foreground">
            Protect sensitive information (DLP)
          </CardTitle>
          <CardDescription>
            Data Loss Prevention &amp; compliance scanning is disabled on the Standard plan.
          </CardDescription>
        </CardHeader>
        <CardContent className="text-xs text-muted-foreground">
          Upgrade to the <strong>Pro plan ($44.99/mo · ₹3,500/mo in India)</strong> in{" "}
          <Link href="/services/email/billing" className="font-medium text-foreground underline underline-offset-4">
            Usage &amp; Subscription
          </Link>{" "}
          to enable DLP rules, Legal Holds, and SIEM audit logging.
        </CardContent>
      </Card>
      )}
      {canSecurityAdmin && planTier === "pro" && (
      <Card className="border-border/80 shadow-none">
        <CardHeader>
          <CardTitle className="font-medium text-foreground">
            Protect sensitive information
          </CardTitle>
          <CardDescription>
            Check outgoing email for sensitive information such as card numbers or API keys.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <Input value={dlpName} onChange={(e) => setDlpName(e.target.value)} placeholder="Rule name" className="h-control sm:h-control-sm" />
            <Select value={dlpType} onValueChange={(v) => setDlpType(v as any)}>
              <SelectTrigger className="h-control-sm"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="ssn">US SSN Pattern</SelectItem>
                <SelectItem value="credit_card">Credit Card (PAN)</SelectItem>
                <SelectItem value="api_key">API / Secret Key</SelectItem>
                <SelectItem value="keyword">Keyword Match</SelectItem>
                <SelectItem value="regex">Custom Regex</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <Input
              value={dlpPattern}
              onChange={(e) => setDlpPattern(e.target.value)}
              placeholder="Keyword or regex (if custom)"
              className="h-control sm:h-control-sm"
            />
            <Select value={dlpAction} onValueChange={(v) => setDlpAction(v as any)}>
              <SelectTrigger className="h-control-sm"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="quarantine">Quarantine & Alert</SelectItem>
                <SelectItem value="block">Block Delivery</SelectItem>
                <SelectItem value="warn_audit">Allow + Log Audit</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <Button
            size="sm"
            onClick={() =>
              runWithStepUp("Create DLP rule", async (tok) => {
                const idToken = await user!.getIdToken()
                const res = await saveDlpRule(idToken, orgId, {
                  name: dlpName,
                  patternType: dlpType,
                  patternValue: dlpPattern,
                  action: dlpAction,
                }, tok)
                if (res.success) {
                  setDlpName("")
                  setDlpPattern("")
                  toast({ title: "DLP Rule Saved" })
                }
                return res
              })
            }
          >
            Add protection rule
          </Button>
          <div className="space-y-2 pt-2 border-t">
            {dlpRules.map((r) => (
              <div key={r.id} className="p-2.5 rounded border flex items-center justify-between text-xs">
                <div>
                  <span className="font-semibold">{r.name}</span>{" "}
                  <Badge variant="outline" className="text-[10px]">{r.patternType} → {r.action}</Badge>
                </div>
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-7 w-7 text-destructive"
                  onClick={() =>
                    runWithStepUp("Delete DLP rule", async (tok) => {
                      const idToken = await user!.getIdToken()
                      return deleteDlpRule(idToken, orgId, r.id, tok)
                    })
                  }
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </Button>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
      )}

      <Card className="border-border/80 shadow-none">
        <CardHeader>
          <CardTitle className="font-medium text-foreground">
            Rules for handling email
          </CardTitle>
          <CardDescription>
            Add disclaimers, block attachment types, or control how external messages are handled.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <Input value={trName} onChange={(e) => setTrName(e.target.value)} placeholder="Rule name" className="h-control sm:h-control-sm" />
            <Select value={trType} onValueChange={(v) => setTrType(v as any)}>
              <SelectTrigger className="h-control-sm"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="append_disclaimer">Append Legal Disclaimer</SelectItem>
                <SelectItem value="block_attachment_ext">Block Attachment Extensions</SelectItem>
                <SelectItem value="sandbox_urls">Harden External Links (noopener/noreferrer)</SelectItem>
                <SelectItem value="moderate_external">Moderate External Mail</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <Input
            value={trConfig}
            onChange={(e) => setTrConfig(e.target.value)}
            placeholder="Disclaimer text or comma-separated extensions (.exe,.bat)"
            className="h-control-sm"
          />
          <Button
            size="sm"
            onClick={() =>
              runWithStepUp("Create Transport rule", async (tok) => {
                const idToken = await user!.getIdToken()
                const res = await saveTransportRule(idToken, orgId, {
                  name: trName,
                  ruleType: trType,
                  configValue: trConfig,
                }, tok)
                if (res.success) {
                  setTrName("")
                  setTrConfig("")
                  toast({ title: "Transport Rule Saved" })
                }
                return res
              })
            }
          >
            Add mail rule
          </Button>
          <div className="space-y-2 pt-2 border-t">
            {transportRules.map((r) => (
              <div key={r.id} className="p-2.5 rounded border flex items-center justify-between text-xs">
                <div className="min-w-0">
                  <span className="font-semibold">{r.name}</span>{" "}
                  <Badge variant="outline" className="text-[10px]">{r.ruleType}</Badge>
                  {r.configValue && <p className="text-[11px] text-muted-foreground truncate">{r.configValue}</p>}
                </div>
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-7 w-7 text-destructive shrink-0"
                  onClick={() =>
                    runWithStepUp("Delete Transport rule", async (tok) => {
                      const idToken = await user!.getIdToken()
                      return deleteTransportRule(idToken, orgId, r.id, tok)
                    })
                  }
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </Button>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  )
}

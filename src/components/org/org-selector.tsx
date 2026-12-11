"use client"

import * as React from "react"
import { Check, ChevronsUpDown, Building2, Loader2, Plus } from "lucide-react"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { useActiveOrg } from "@/hooks/use-active-org"
import { useUser } from "@/firebase"
import { useToast } from "@/hooks/use-toast"
import { createOrganizationWorkspace } from "@/app/actions/organization"
import { validateDomain } from "@/lib/domain-validation"

export function OrgSelector({
  selectedId,
  onSelect,
  compact = false
}: {
  selectedId?: string,
  onSelect?: (id: string) => void,
  compact?: boolean
}) {
  const { orgs, activeOrgId, setActiveOrgId, loading } = useActiveOrg()
  const { user } = useUser()
  const { toast } = useToast()

  const [open, setOpen] = React.useState(false)
  const [isAddOrgOpen, setIsAddOrgOpen] = React.useState(false)
  const [newOrgName, setNewOrgName] = React.useState("")
  const [newOrgDomain, setNewOrgDomain] = React.useState("")
  const [legalAccepted, setLegalAccepted] = React.useState(false)
  const [isSubmitting, setIsSubmitting] = React.useState(false)
  const [formError, setFormError] = React.useState("")
  const submittingRef = React.useRef(false)

  // Support both hook sync and explicit prop override
  const currentId = selectedId || activeOrgId
  const handleSelect = onSelect || setActiveOrgId
  const selected = orgs.find((org) => org.id === currentId)

  const handleCreateOrg = async (e: React.FormEvent) => {
    e.preventDefault()
    if (submittingRef.current) return
    if (!user) {
      toast({
        variant: "destructive",
        title: "Authentication Required",
        description: "You must be signed in to add an organization."
      })
      return
    }

    const cleanName = newOrgName.trim()
    const domainCheck = validateDomain(newOrgDomain)

    if (!cleanName || cleanName.length < 3) {
      setFormError("Organization name must be at least 3 characters.")
      return
    }

    if (!domainCheck.valid) {
      setFormError(domainCheck.error || "A valid root domain (e.g. example.com) is required.")
      return
    }

    if (!legalAccepted) {
      setFormError("You must accept the Terms of Service and Privacy Policy to continue.")
      return
    }

    submittingRef.current = true
    setFormError("")
    setIsSubmitting(true)

    try {
      const idToken = await user.getIdToken()
      const res = await createOrganizationWorkspace(idToken, {
        name: cleanName,
        domain: domainCheck.domain,
        legalAccepted,
      })
      if (!res.success || !res.data?.id) {
        throw new Error(res.error || "Failed to create organization.")
      }

      handleSelect(res.data.id)
      setIsAddOrgOpen(false)
      setNewOrgName("")
      setNewOrgDomain("")
      toast({
        title: "Organization Registered",
        description: `${cleanName} has been created and set as the active organization.`
      })
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Registration Failed",
        description: err?.message || "Failed to create organization."
      })
    } finally {
      submittingRef.current = false
      setIsSubmitting(false)
    }
  }

  const triggerButton = (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-label="Select organization"
          disabled={loading}
          className={cn(
            "justify-between h-control font-medium border-border bg-card hover:bg-background hover:border-input hover:text-foreground transition-all shadow-sm rounded-lg text-foreground",
            compact ? "w-full min-w-0 flex-1 md:flex-none md:w-auto md:min-w-[180px] md:max-w-[280px]" : "w-full max-w-[450px]"
          )}
        >
          <div className="flex items-center gap-2 truncate">
            {loading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-primary shrink-0" />
            ) : (
              <Building2 className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            )}
            <span className="truncate text-foreground">
              {selected ? selected.name : (loading ? "Syncing..." : "Select Organization")}
            </span>
          </div>
          <ChevronsUpDown className="ml-2 h-3 w-3 shrink-0 opacity-55 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className={cn(
          "p-0 shadow-xl border-border bg-card overflow-hidden rounded-lg max-w-[calc(100vw-1.5rem)]",
          compact ? "w-[260px] sm:w-[280px]" : "w-[calc(100vw-2rem)] sm:w-[450px]"
        )}
        align="start"
      >
        <Command className="bg-card">
          <CommandInput
            placeholder="Search organizations..."
            className="h-control-lg text-base text-foreground placeholder:text-muted-foreground bg-transparent outline-none focus:ring-0"
          />
          <CommandList className="border-t border-border max-h-[300px]">
            <CommandEmpty className="text-xs py-4 text-muted-foreground text-center">No organizations found.</CommandEmpty>
            <CommandGroup>
              {orgs.map((inst) => {
                const isSelected = currentId === inst.id

                return (
                  <CommandItem
                    key={inst.id}
                    value={`${inst.name} ${inst.domain || ''}`}
                    onSelect={() => {
                      handleSelect(inst.id)
                      setOpen(false)
                    }}
                    className={cn(
                      "group text-xs py-2 px-2.5 cursor-pointer transition-colors m-1 rounded-md flex items-center justify-between gap-2",
                      isSelected
                        ? "bg-muted text-foreground data-[selected=true]:bg-muted font-semibold border border-border/80"
                        : "text-foreground hover:bg-background hover:text-foreground data-[selected=true]:bg-background data-[selected=true]:text-foreground"
                    )}
                  >
                    <div className="flex items-center gap-2.5 min-w-0 flex-1">
                      <Building2
                        className="h-3.5 w-3.5 shrink-0 text-black dark:text-white"
                      />
                      <div className="flex flex-col min-w-0 flex-1">
                        <span className="font-bold text-foreground truncate text-xs">
                          {inst.name}
                        </span>
                        {inst.domain && (
                          <span className="text-[10px] text-muted-foreground font-medium truncate">
                            {inst.domain}
                          </span>
                        )}
                      </div>
                    </div>
                    {isSelected && (
                      <Check className="h-3.5 w-3.5 shrink-0 text-foreground ml-auto" />
                    )}
                  </CommandItem>
                )
              })}
            </CommandGroup>
          </CommandList>
          <div className="p-1 border-t border-border bg-background/50">
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                setFormError("")
                setIsAddOrgOpen(true)
              }}
              className="min-h-control w-full flex items-center gap-2 px-4 text-sm font-semibold text-primary hover:bg-muted hover:text-foreground rounded transition-colors text-left"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Organization</span>
            </button>
          </div>
        </Command>
      </PopoverContent>
    </Popover>
  )

  return (
    <>
      {compact ? (
        triggerButton
      ) : (
        <div className="flex items-center gap-4 py-3 px-4 bg-card border border-border rounded-lg shadow-sm">
          <div className="flex flex-col gap-1.5">
            <span className="text-[11px] font-medium text-muted-foreground">Organization</span>
            {triggerButton}
          </div>
        </div>
      )}

      {/* Add Organization Dialog */}
      <Dialog open={isAddOrgOpen} onOpenChange={setIsAddOrgOpen}>
        <DialogContent className="max-w-md bg-card p-0 overflow-hidden rounded-xl border border-border shadow-xl">
          <DialogHeader className="border-b border-border bg-card p-5">
            <div className="flex items-center gap-2">
              <Building2 className="w-4 h-4 text-primary" />
              <DialogTitle className="font-headline font-bold text-base text-foreground">
                Add Organization
              </DialogTitle>
            </div>
          </DialogHeader>

          <form onSubmit={handleCreateOrg}>
            <div className="p-5 space-y-4">
              {formError && (
                <div className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-xs text-red-600 dark:text-red-400 font-medium">
                  {formError}
                </div>
              )}

              <div className="space-y-1.5">
                <Label htmlFor="add-org-name" className="text-xs font-bold text-foreground">
                  Organization Legal Name *
                </Label>
                <Input
                  id="add-org-name"
                  placeholder="Example Company"
                  value={newOrgName}
                  onChange={(e) => {
                    setNewOrgName(e.target.value)
                    if (formError) setFormError("")
                  }}
                  className="h-control border-border font-medium"
                  required
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="add-org-domain" className="text-xs font-bold text-foreground">
                  Primary Root Domain *
                </Label>
                <Input
                  id="add-org-domain"
                  placeholder="example.com"
                  value={newOrgDomain}
                  onChange={(e) => {
                    setNewOrgDomain(e.target.value)
                    if (formError) setFormError("")
                  }}
                  className="h-control border-border font-medium"
                  required
                />
                <p className="text-[10px] text-muted-foreground">
                  Domain name cannot be edited again.
                </p>
              </div>

              <div className="flex items-start gap-2 pt-1">
                <input
                  type="checkbox"
                  id="add-org-legal-accept"
                  checked={legalAccepted}
                  onChange={(e) => {
                    setLegalAccepted(e.target.checked)
                    if (formError) setFormError("")
                  }}
                  required
                  className="mt-0.5 h-4 w-4 rounded border-input text-primary focus:ring-primary"
                />
                <label
                  htmlFor="add-org-legal-accept"
                  className="text-xs text-muted-foreground leading-relaxed cursor-pointer select-none"
                >
                  I agree to the{" "}
                  <a
                    href="https://revlet.me/terms/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-primary hover:underline font-medium"
                  >
                    Terms of Service
                  </a>{" "}
                  and{" "}
                  <a
                    href="https://revlet.me/privacy/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-primary hover:underline font-medium"
                  >
                    Privacy Policy
                  </a>
                  .
                </label>
              </div>
            </div>

            <DialogFooter className="bg-background/80 p-4 border-t border-border flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setIsAddOrgOpen(false)}
                className="h-control font-bold rounded-lg border-border hover:text-foreground hover:bg-muted"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={isSubmitting || !legalAccepted}
                className="h-control px-4 font-bold rounded-lg bg-primary hover:bg-primary/95 text-primary-foreground shadow-sm"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" />
                    Adding...
                  </>
                ) : (
                  "Add Organization"
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  )
}

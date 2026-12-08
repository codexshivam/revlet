import type { User } from "firebase/auth"

export interface GovernanceSectionProps {
  visible: boolean
  orgId: string
  user: User | null | undefined
  busy: boolean
  runWithStepUp: (
    label: string,
    action: (token: string) => Promise<{ success: boolean; error?: string }>
  ) => Promise<void>
}

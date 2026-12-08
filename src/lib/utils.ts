import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"

const mergeClasses = extendTailwindMerge({
  extend: {
    theme: { spacing: ["control-sm", "control", "control-lg", "workspace-header"] },
    classGroups: { rounded: [{ rounded: ["control", "panel"] }] },
  },
})

export function cn(...inputs: ClassValue[]) {
  return mergeClasses(clsx(inputs))
}

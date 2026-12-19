import * as React from "react"

import { cn } from "@/lib/utils"

interface InputProps extends React.ComponentProps<"input"> {
  controlSize?: "compact" | "default" | "large"
}

const controlHeights = {
  compact: "h-control-sm",
  default: "h-control",
  large: "h-control-lg",
} as const

const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, type, controlSize = "default", ...props }, ref) => {
    return (
      <input
        type={type}
        className={cn(
          "flex min-w-0 w-full rounded-control border border-input bg-background px-3 text-sm ring-offset-background file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 aria-[invalid=true]:border-destructive aria-[invalid=true]:ring-destructive disabled:cursor-not-allowed disabled:opacity-50",
          controlHeights[controlSize],
          className
        )}
        ref={ref}
        {...props}
      />
    )
  }
)
Input.displayName = "Input"

export { Input }

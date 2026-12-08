import * as React from "react"

import { cn } from "@/lib/utils"

const cardVariants = {
  outlined: "border-border",
  elevated: "border-border shadow-sm",
  filled: "border-transparent bg-muted",
  interactive: "border-border transition-colors hover:border-ring focus-within:border-ring",
} as const

interface CardProps extends React.HTMLAttributes<HTMLDivElement> {
  variant?: keyof typeof cardVariants
}

const Card = React.forwardRef<
  HTMLDivElement,
  CardProps
>(({ className, variant = "outlined", ...props }, ref) => (
  <div
    ref={ref}
    className={cn(
      "min-w-0 rounded-panel border bg-card text-card-foreground",
      cardVariants[variant],
      className
    )}
    {...props}
  />
))
Card.displayName = "Card"

const CardHeader = React.forwardRef<
  HTMLDivElement,
  CardProps
>(({ className, variant = "outlined", ...props }, ref) => (
  <div
    ref={ref}
    className={cn("flex flex-col space-y-2 p-6", className)}
    {...props}
  />
))
CardHeader.displayName = "CardHeader"

const CardTitle = React.forwardRef<
  HTMLDivElement,
  CardProps
>(({ className, variant = "outlined", ...props }, ref) => (
  <div
    ref={ref}
    className={cn(
      "text-base font-semibold leading-6",
      className
    )}
    {...props}
  />
))
CardTitle.displayName = "CardTitle"

const CardDescription = React.forwardRef<
  HTMLDivElement,
  CardProps
>(({ className, variant = "outlined", ...props }, ref) => (
  <div
    ref={ref}
    className={cn("text-sm text-muted-foreground", className)}
    {...props}
  />
))
CardDescription.displayName = "CardDescription"

const CardContent = React.forwardRef<
  HTMLDivElement,
  CardProps
>(({ className, variant = "outlined", ...props }, ref) => (
  <div ref={ref} className={cn("px-6 pb-6", className)} {...props} />
))
CardContent.displayName = "CardContent"

const CardFooter = React.forwardRef<
  HTMLDivElement,
  CardProps
>(({ className, variant = "outlined", ...props }, ref) => (
  <div
    ref={ref}
    className={cn("flex items-center gap-4 px-6 pb-6", className)}
    {...props}
  />
))
CardFooter.displayName = "CardFooter"

export { Card, CardHeader, CardFooter, CardTitle, CardDescription, CardContent }

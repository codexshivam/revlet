"use client"

// Inspired by react-hot-toast library
import * as React from "react"

import type {
  ToastActionElement,
  ToastProps,
} from "@/components/ui/toast"

const TOAST_LIMIT = 3
const TOAST_REMOVE_DELAY = 500

type ToasterToast = ToastProps & {
  id: string
  title?: React.ReactNode
  description?: React.ReactNode
  action?: ToastActionElement
}

const actionTypes = {
  ADD_TOAST: "ADD_TOAST",
  UPDATE_TOAST: "UPDATE_TOAST",
  DISMISS_TOAST: "DISMISS_TOAST",
  REMOVE_TOAST: "REMOVE_TOAST",
} as const

let count = 0

function genId() {
  count = (count + 1) % Number.MAX_SAFE_INTEGER
  return count.toString()
}

type ActionType = typeof actionTypes

type Action =
  | {
      type: ActionType["ADD_TOAST"]
      toast: ToasterToast
    }
  | {
      type: ActionType["UPDATE_TOAST"]
      toast: Partial<ToasterToast>
    }
  | {
      type: ActionType["DISMISS_TOAST"]
      toastId?: ToasterToast["id"]
    }
  | {
      type: ActionType["REMOVE_TOAST"]
      toastId?: ToasterToast["id"]
    }

interface State {
  toasts: ToasterToast[]
}

const toastTimeouts = new Map<string, ReturnType<typeof setTimeout>>()

const addToRemoveQueue = (toastId: string) => {
  if (toastTimeouts.has(toastId)) {
    return
  }

  const timeout = setTimeout(() => {
    toastTimeouts.delete(toastId)
    dispatch({
      type: "REMOVE_TOAST",
      toastId: toastId,
    })
  }, TOAST_REMOVE_DELAY)

  toastTimeouts.set(toastId, timeout)
}

const clearRemoveTimeout = (toastId: string) => {
  const existing = toastTimeouts.get(toastId)
  if (existing) {
    clearTimeout(existing)
    toastTimeouts.delete(toastId)
  }
}

export const reducer = (state: State, action: Action): State => {
  switch (action.type) {
    case "ADD_TOAST": {
      // Deduplicate identical currently-open toasts (same variant, title, description)
      const dupIndex = state.toasts.findIndex(
        (t) =>
          t.open !== false &&
          t.variant === action.toast.variant &&
          typeof t.title === "string" &&
          t.title === action.toast.title &&
          typeof t.description === "string" &&
          t.description === action.toast.description
      )
      if (dupIndex !== -1) {
        return state
      }
      const nextToasts = [action.toast, ...state.toasts]
      const evicted = nextToasts.slice(TOAST_LIMIT)
      evicted.forEach((t) => clearRemoveTimeout(t.id))
      return {
        ...state,
        toasts: nextToasts.slice(0, TOAST_LIMIT),
      }
    }

    case "UPDATE_TOAST":
      return {
        ...state,
        toasts: state.toasts.map((t) =>
          t.id === action.toast.id ? { ...t, ...action.toast } : t
        ),
      }

    case "DISMISS_TOAST": {
      const { toastId } = action

      // ! Side effects ! - This could be extracted into a dismissToast() action,
      // but I'll keep it here for simplicity
      if (toastId) {
        addToRemoveQueue(toastId)
      } else {
        state.toasts.forEach((toast) => {
          addToRemoveQueue(toast.id)
        })
      }

      return {
        ...state,
        toasts: state.toasts.map((t) =>
          t.id === toastId || toastId === undefined
            ? {
                ...t,
                open: false,
              }
            : t
        ),
      }
    }
    case "REMOVE_TOAST":
      if (action.toastId === undefined) {
        toastTimeouts.forEach((timeout) => clearTimeout(timeout))
        toastTimeouts.clear()
        return {
          ...state,
          toasts: [],
        }
      }
      clearRemoveTimeout(action.toastId)
      return {
        ...state,
        toasts: state.toasts.filter((t) => t.id !== action.toastId),
      }
  }
}

const listeners: Array<(state: State) => void> = []

let memoryState: State = { toasts: [] }

function dispatch(action: Action) {
  memoryState = reducer(memoryState, action)
  listeners.forEach((listener) => {
    listener(memoryState)
  })
}

type Toast = Omit<ToasterToast, "id">

function cleanToastMessage(msg: any): any {
  if (typeof msg !== "string") return msg

  let cleaned: string = msg.trim()

  // Remove technical prefixes and system/tool identifiers
  cleaned = cleaned.replace(/^Firebase:\s*/i, "")
  cleaned = cleaned.replace(/^FirebaseError:\s*/i, "")
  cleaned = cleaned.replace(/^Error:\s*/i, "")
  cleaned = cleaned.replace(/^Cloudflare API error:\s*/i, "")

  // Normalize common auth codes into human-readable messages
  if (/auth\/email-already-in-use/i.test(cleaned)) {
    return "This email address is already registered."
  }
  if (/auth\/(invalid-credential|user-not-found|wrong-password)/i.test(cleaned)) {
    return "Invalid email or password."
  }
  if (/auth\/weak-password/i.test(cleaned)) {
    return "Password must be at least 12 characters."
  }
  if (/auth\/too-many-requests/i.test(cleaned)) {
    return "Too many attempts. Please try again in a few moments."
  }
  if (/auth\/network-request-failed/i.test(cleaned)) {
    return "Network connection issue. Please check your connection and try again."
  }
  if (/auth\/invalid-email/i.test(cleaned)) {
    return "Please enter a valid email address."
  }
  if (/(permission-denied|PERMISSION_DENIED)/i.test(cleaned)) {
    return "You do not have permission to perform this action."
  }

  // Strip stack traces or raw internal error dumps
  if (/\n\s*at\s+\S+/m.test(cleaned)) {
    cleaned = cleaned.split(/\r?\n/)[0].trim()
  }

  // Strip only known Firebase/SDK parenthetical error codes (avoid stripping user strings like "(read/write)")
  cleaned = cleaned.replace(
    /\s*\((?:auth|firestore|storage|functions|app-check|messaging)\/[a-z0-9_-]+\)\.?/gi,
    "."
  )

  return cleaned.trim()
}

function toast({ ...props }: Toast) {
  const id = genId()

  const sanitizedProps: Toast = {
    ...props,
    title: cleanToastMessage(props.title),
    description: cleanToastMessage(props.description)
  }

  const update = (nextProps: Partial<ToasterToast>) =>
    dispatch({
      type: "UPDATE_TOAST",
      toast: {
        ...nextProps,
        ...(nextProps.title !== undefined ? { title: cleanToastMessage(nextProps.title) } : {}),
        ...(nextProps.description !== undefined ? { description: cleanToastMessage(nextProps.description) } : {}),
        id,
      },
    })
  const dismiss = () => dispatch({ type: "DISMISS_TOAST", toastId: id })

  dispatch({
    type: "ADD_TOAST",
    toast: {
      ...sanitizedProps,
      id,
      open: true,
      onOpenChange: (open) => {
        if (!open) dismiss()
      },
    },
  })

  return {
    id: id,
    dismiss,
    update,
  }
}

function useToast() {
  const [state, setState] = React.useState<State>(memoryState)

  React.useEffect(() => {
    listeners.push(setState)
    setState(memoryState)
    return () => {
      const index = listeners.indexOf(setState)
      if (index > -1) {
        listeners.splice(index, 1)
      }
    }
  }, [])

  return {
    ...state,
    toast,
    dismiss: (toastId?: string) => dispatch({ type: "DISMISS_TOAST", toastId }),
  }
}

export { useToast, toast }

"use client"

import { useCallback } from "react"
import { useUser } from "@/firebase"

/**
 * Hook to get a fresh Firebase ID token for API calls
 */
export function useIdToken() {
  const { user } = useUser()

  const getIdToken = useCallback(async () => {
    if (!user) throw new Error("No authenticated user")
    return user.getIdToken()
  }, [user])

  const authenticatedFetch = useCallback(async (url: string, options: RequestInit = {}) => {
    if (!user) throw new Error("No authenticated user")
    
    const idToken = await user.getIdToken()
    
    return fetch(url, {
      ...options,
      headers: {
        ...options.headers,
        Authorization: `Bearer ${await user.getIdToken()}`,
        "Content-Type": "application/json",
      },
    })
  }, [user])

  return { user, getIdToken, authenticatedFetch }
}
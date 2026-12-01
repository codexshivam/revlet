import { setDoc, doc, serverTimestamp } from "firebase/firestore"

/**
 * Syncs only client-allowlisted user profile fields to `/users/{userId}`
 * (per firestore.rules). Organization & team membership lists are maintained
 * exclusively via server-side Admin SDK actions and realtime listeners.
 */
export async function syncUserOrganizations(
  db: any,
  userId: string,
  userEmail: string,
  userDisplayName: string
) {
  if (!db || !userId || !userEmail) return
  try {
    const userRef = doc(db, "users", userId)
    await setDoc(
      userRef,
      {
        email: userEmail.toLowerCase().trim(),
        ...(userDisplayName ? { displayName: userDisplayName.trim().slice(0, 120) } : {}),
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    )
  } catch {
    // Non-blocking profile sync
  }
}

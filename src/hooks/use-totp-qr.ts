import { useEffect, useState } from "react"

export function useTotpQr(uri: string | null) {
  const [result, setResult] = useState<{ uri: string; url: string } | null>(null)

  useEffect(() => {
    if (!uri) {
      setResult(null)
      return
    }

    let active = true
    void import("qrcode")
      .then(({ toDataURL }) => toDataURL(uri, { width: 176, margin: 1 }))
      .then((url) => {
        if (active) setResult({ uri, url })
      })
      .catch(() => {
        if (active) setResult(null)
      })

    return () => { active = false }
  }, [uri])

  return result?.uri === uri ? result.url : null
}

"use client"

import { useState } from "react"
import { Button } from "@/components/ui/button"

export function ConsentButtons({ code }: { code: string }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")

  async function answer(accept: boolean) {
    setPending(true)
    setError("")
    const res = await fetch("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accept, consent_code: code }),
    })
    const data = await res.json().catch(() => null)
    if (res.ok && data?.redirectURI) {
      window.location.href = data.redirectURI
      return
    }
    setPending(false)
    setError(
      data?.error_description ??
        data?.message ??
        "Something went wrong. Start again from your AI app.",
    )
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-2">
        <Button
          variant="outline"
          className="flex-1"
          disabled={pending}
          onClick={() => answer(false)}
        >
          Deny
        </Button>
        <Button
          variant="accent"
          className="flex-1"
          disabled={pending}
          onClick={() => answer(true)}
        >
          Allow
        </Button>
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  )
}

import { headers } from "next/headers"
import { redirect } from "next/navigation"
import type { Metadata } from "next"
import { MailIcon } from "lucide-react"

import { auth } from "@/lib/auth"
import { APP_NAME } from "@/lib/constants"
import { prisma } from "@/lib/prisma"
import { ConsentButtons } from "./consent-buttons"

// The consent code in the URL works like a password; don't leak it.
export const metadata: Metadata = {
  title: "Allow access",
  referrer: "no-referrer",
}

export default async function ConsentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>
}) {
  const { consent_code: code } = await searchParams
  const session = await auth.api.getSession({ headers: await headers() })
  if (!session) redirect("/")

  // App and return address come from the stored request, never from the URL,
  // so a crafted link can't show one app's name for another app's request.
  const pending = code
    ? await prisma.verification.findFirst({ where: { identifier: code } })
    : null
  const request =
    pending && pending.expiresAt > new Date()
      ? (JSON.parse(pending.value) as {
          clientId: string
          redirectURI: string
          userId: string
          requireConsent?: boolean
        })
      : null
  const client =
    request?.requireConsent && request.userId === session.user.id
      ? await prisma.oauthApplication.findUnique({
          where: { clientId: request.clientId },
        })
      : null
  // Where the access goes; shown so a look-alike app is easy to spot.
  const host =
    request && URL.canParse(request.redirectURI)
      ? new URL(request.redirectURI).host
      : null

  return (
    <main className="flex min-h-svh items-center justify-center bg-background p-6">
      <div className="flex w-full max-w-sm flex-col gap-6">
        <div className="flex items-center gap-2.5">
          <span className="flex size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground">
            <MailIcon className="size-4" strokeWidth={2.4} />
          </span>
          <span className="font-heading text-[15px] font-semibold">
            {APP_NAME}
          </span>
        </div>

        {!code || !client ? (
          <p className="text-muted-foreground">
            This link is not valid. Start the connection again from your AI app.
          </p>
        ) : (
          <>
            <div className="flex flex-col gap-1">
              <h1 className="font-heading text-xl font-semibold">
                Allow {client.name}?
              </h1>
              <p className="text-muted-foreground">
                {host ? (
                  <>
                    Sends you back to{" "}
                    <span className="font-mono text-foreground">{host}</span>.
                  </>
                ) : null}{" "}
                Signed in as {session.user.email}.
              </p>
            </div>
            <div className="rounded-xl border bg-card p-4">
              <p className="mb-2 font-medium">It will be able to:</p>
              <ul className="list-inside list-disc space-y-1 text-muted-foreground">
                <li>See, add, edit and delete contacts and lists</li>
                <li>Create and edit templates and campaigns</li>
                <li>Send and schedule emails</li>
              </ul>
            </div>
            <ConsentButtons code={code} />
            <p className="text-xs text-muted-foreground">
              Only allow apps you started connecting yourself. You can
              disconnect it any time on the AI (MCP) page.
            </p>
          </>
        )}
      </div>
    </main>
  )
}

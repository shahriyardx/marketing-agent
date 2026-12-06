"use client"

import { useEffect } from "react"
import { RefreshCwIcon } from "lucide-react"

import { trpc } from "@/lib/trpc/client"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { timeAgo } from "./status"

type Mailbox = {
  enabled: boolean
  port25: { ok: boolean; error?: string } | null
  paused: string[]
  asked: number
  todo: number
  missing: number
}

/** Second step: asking mail servers whether each mailbox exists. */
function MailboxLine({ m }: { m: Mailbox }) {
  const text = !m.enabled
    ? "Mailbox check is off (MAILBOX_CHECK=off)."
    : m.port25 && !m.port25.ok
      ? "Mailbox check can't run: this server can't reach mail servers (port 25 blocked by the host)."
      : `Mailbox check: ${m.asked.toLocaleString()} asked, ${m.todo.toLocaleString()} to go, ${m.missing.toLocaleString()} don't exist.${m.paused.length ? ` Paused (server asked us to slow down): ${m.paused.join(", ")}.` : ""}`
  return <span className="basis-full">{text}</span>
}

/** Progress of the background address check, with "Recheck all". */
export function AddressCheckBar() {
  const utils = trpc.useUtils()
  const { data } = trpc.contacts.checkStatus.useQuery(undefined, {
    refetchInterval: (q) =>
      q.state.data && q.state.data.checked < q.state.data.total ? 5000 : 30000,
  })
  const recheck = trpc.contacts.recheckAll.useMutation({
    onSuccess: () => utils.contacts.checkStatus.invalidate(),
  })

  // New results in: refresh the tab counts and the table.
  const checked = data?.checked
  useEffect(() => {
    if (checked !== undefined) utils.contacts.invalidate()
  }, [checked, utils])

  if (!data) return null
  const running = data.checked < data.total
  const pct = data.total ? Math.floor((data.checked / data.total) * 100) : 100

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-card px-3.5 py-2.5 text-xs text-muted-foreground">
      <span
        className={cn(
          "size-1.5 rounded-full",
          running ? "animate-pulse bg-primary" : "bg-success",
        )}
      />
      <span className="text-foreground">
        {running
          ? `Checking addresses: ${data.checked.toLocaleString()} of ${data.total.toLocaleString()} (${pct}%)`
          : `All ${data.total.toLocaleString()} addresses checked`}
      </span>
      <span>
        Runs in the background every 10 seconds, 20,000 at a time. New contacts
        are checked within a minute.
        {data.lastCheckedAt && ` Last check ${timeAgo(data.lastCheckedAt)}.`}
      </span>
      <MailboxLine m={data.mailbox} />
      <Button
        variant="ghost"
        size="sm"
        className="ml-auto"
        disabled={recheck.isPending || running}
        onClick={() => recheck.mutate()}
      >
        <RefreshCwIcon className={cn(recheck.isPending && "animate-spin")} />
        Recheck all
      </Button>
    </div>
  )
}

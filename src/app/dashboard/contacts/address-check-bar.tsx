"use client"

import { useEffect } from "react"
import { PauseIcon, PlayIcon, RefreshCwIcon } from "lucide-react"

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
function MailboxLine({ m, paused }: { m: Mailbox; paused: boolean }) {
  const text = paused
    ? `Mailbox check paused: ${m.asked.toLocaleString()} asked, ${m.todo.toLocaleString()} to go, ${m.missing.toLocaleString()} don't exist.`
    : !m.enabled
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
  const pause = trpc.contacts.setChecksPaused.useMutation({
    onSuccess: () => utils.contacts.checkStatus.invalidate(),
  })

  // New results in: refresh the tab counts and the table.
  const checked = data?.checked
  useEffect(() => {
    if (checked !== undefined) utils.contacts.invalidate()
  }, [checked, utils])

  if (!data) return null
  const paused = data.paused
  const running = data.checked < data.total && !paused
  const pct = data.total ? Math.floor((data.checked / data.total) * 100) : 100

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-card px-3.5 py-2.5 text-xs text-muted-foreground">
      <span
        className={cn(
          "size-1.5 rounded-full",
          paused
            ? "bg-muted-foreground"
            : running
              ? "animate-pulse bg-primary"
              : "bg-success",
        )}
      />
      <span className="text-foreground">
        {paused
          ? `Paused: ${data.checked.toLocaleString()} of ${data.total.toLocaleString()} addresses checked (${pct}%)`
          : running
            ? `Checking addresses: ${data.checked.toLocaleString()} of ${data.total.toLocaleString()} (${pct}%)`
            : `All ${data.total.toLocaleString()} addresses checked`}
      </span>
      <span>
        Runs in the background every 10 seconds, 20,000 at a time. New contacts
        are checked within a minute.
        {data.lastCheckedAt && ` Last check ${timeAgo(data.lastCheckedAt)}.`}
      </span>
      <MailboxLine m={data.mailbox} paused={paused} />
      <div className="ml-auto flex gap-1">
        <Button
          variant="ghost"
          size="sm"
          disabled={pause.isPending}
          onClick={() => pause.mutate({ paused: !paused })}
        >
          {paused ? <PlayIcon /> : <PauseIcon />}
          {paused ? "Resume" : "Pause"}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={recheck.isPending}
          title="Check every address again, from the start"
          onClick={() => recheck.mutate()}
        >
          <RefreshCwIcon className={cn(recheck.isPending && "animate-spin")} />
          Recheck all
        </Button>
      </div>
    </div>
  )
}

"use client"

import { useEffect, useState } from "react"
import { PauseIcon, PlayIcon, RefreshCwIcon } from "lucide-react"

import { trpc } from "@/lib/trpc/client"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { timeAgo } from "./status"

type Tone = "done" | "running" | "paused" | "error" | "waiting"

const DOT: Record<Tone, string> = {
  done: "bg-success",
  running: "animate-pulse bg-primary",
  paused: "bg-muted-foreground",
  error: "bg-destructive",
  waiting: "bg-warning",
}
const BAR: Record<Tone, string> = {
  done: "bg-success",
  running: "bg-primary",
  paused: "bg-muted-foreground",
  error: "bg-destructive",
  waiting: "bg-warning",
}

const n = (v: number) => v.toLocaleString()

function Chip({ tone, label }: { tone: Tone; label: string }) {
  return (
    <span className="ml-auto inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] text-muted-foreground">
      <span className={cn("size-1.5 rounded-full", DOT[tone])} />
      {label}
    </span>
  )
}

/** One of the two checks: number, progress bar, a line under it. */
function Step(props: {
  no: string
  title: string
  tone: Tone
  status: string
  value: number
  of: string
  pct: number
  children: React.ReactNode
}) {
  return (
    <div className="min-w-0 px-4 pt-3.5 pb-4">
      <div className="mb-2.5 flex items-center gap-2">
        <span className="font-mono text-[11px] text-muted-foreground/70">
          {props.no}
        </span>
        <span className="font-medium text-foreground">{props.title}</span>
        <Chip tone={props.tone} label={props.status} />
      </div>
      <div className="mb-2.5 flex items-baseline gap-2">
        <span className="font-mono text-xl tracking-tight text-foreground tabular-nums">
          {n(props.value)}
        </span>
        <span className="text-muted-foreground">{props.of}</span>
      </div>
      <div className="h-1 overflow-hidden rounded-full bg-muted">
        <div
          className={cn("h-full rounded-full transition-all", BAR[props.tone])}
          style={{ width: `${Math.max(props.pct, props.value ? 1 : 0)}%` }}
        />
      </div>
      <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
        {props.children}
      </div>
    </div>
  )
}

const PTR = "this server's IP has no reverse DNS (PTR) name"

/** The two background checks (src/lib/email-check.ts, mailbox-check.ts). */
export function AddressCheckBar() {
  const utils = trpc.useUtils()
  const [showFix, setShowFix] = useState(false)
  const { data } = trpc.contacts.checkStatus.useQuery(undefined, {
    refetchInterval: (q) => {
      const d = q.state.data
      return d && !d.paused && (d.checked < d.total || d.mailbox.todo > 0)
        ? 5000
        : 30000
    },
  })
  const recheck = trpc.contacts.recheckAll.useMutation({
    onSuccess: () => utils.contacts.checkStatus.invalidate(),
  })
  const pause = trpc.contacts.setChecksPaused.useMutation({
    onSuccess: () => utils.contacts.checkStatus.invalidate(),
  })

  // New results in: refresh the tab counts and the table.
  const progress = data && `${data.checked}/${data.mailbox.missing}`
  useEffect(() => {
    if (progress) utils.contacts.invalidate()
  }, [progress, utils])

  if (!data) return null
  const { paused, mailbox: m } = data

  // Step 1: quick check
  const quickDone = data.checked >= data.total
  const quickTone: Tone = paused ? "paused" : quickDone ? "done" : "running"
  const quickStatus = paused ? "Paused" : quickDone ? "Done" : "Running"

  // Step 2: mailbox check
  const mTotal = m.asked + m.todo
  const blocked = m.port25 !== null && !m.port25.ok
  const [mTone, mStatus]: [Tone, string] = paused
    ? ["paused", "Paused"]
    : !m.enabled
      ? ["paused", "Off"]
      : blocked
        ? ["error", "Can't run"]
        : m.todo === 0
          ? ["done", "Done"]
          : ["running", "Running"]

  const topWhy = m.pausedWhy[0]?.[0]
  const retryAt = m.nextRetryAt
    ? new Date(m.nextRetryAt).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      })
    : null

  return (
    <div className="rounded-lg border bg-card text-xs">
      <div className="flex items-center justify-between gap-4 border-b px-4 py-3">
        <div>
          <div className="font-heading text-[13px] font-semibold text-foreground">
            Address checks
          </div>
          <div className="text-muted-foreground">
            Runs in the background. No email is sent.
          </div>
        </div>
        <div className="flex gap-1">
          <Button
            variant="outline"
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
            <RefreshCwIcon
              className={cn(recheck.isPending && "animate-spin")}
            />
            Recheck all
          </Button>
        </div>
      </div>

      <div className="grid divide-y md:grid-cols-2 md:divide-x md:divide-y-0">
        <Step
          no="01"
          title="Quick check"
          tone={quickTone}
          status={quickStatus}
          value={data.checked}
          of={`of ${n(data.total)} addresses`}
          pct={data.total ? (data.checked / data.total) * 100 : 100}
        >
          <span>Format, domain, throwaway, fake sign-ups</span>
          {data.lastCheckedAt && (
            <span className="ml-auto">
              Last run{" "}
              <span className="text-foreground">
                {timeAgo(data.lastCheckedAt)}
              </span>
            </span>
          )}
        </Step>
        <Step
          no="02"
          title="Mailbox check"
          tone={mTone}
          status={mStatus}
          value={m.asked}
          of={`of ${n(mTotal)} asked`}
          pct={mTotal ? (m.asked / mTotal) * 100 : 100}
        >
          {blocked ? (
            <span>
              Port 25 is blocked by the host, so mail servers can't be asked.
            </span>
          ) : (
            <>
              <span>
                <span className="font-mono text-foreground tabular-nums">
                  {n(m.missing)}
                </span>{" "}
                don't exist
              </span>
              <span>
                <span className="font-mono text-foreground tabular-nums">
                  {n(m.todo)}
                </span>{" "}
                to go
              </span>
              <span className="ml-auto">Asks each mail server</span>
            </>
          )}
        </Step>
      </div>

      {m.pausedCount > 0 && !paused && (
        <div className="rounded-b-lg border-t bg-background/40 px-4 py-2.5 text-muted-foreground">
          <div className="flex items-center gap-2.5">
            <span className="size-1.5 shrink-0 rounded-full bg-warning" />
            <span>
              <span className="font-medium text-foreground">
                {n(m.pausedCount)} mail{" "}
                {m.pausedCount === 1 ? "server" : "servers"} on hold
              </span>
              {topWhy && ` · mostly because ${topWhy}`}
              {retryAt && ` · next try ${retryAt}`}
            </span>
            {topWhy === PTR && (
              <button
                type="button"
                className="ml-auto shrink-0 text-primary hover:underline"
                onClick={() => setShowFix((v) => !v)}
              >
                {showFix ? "Hide" : "How to fix"}
              </button>
            )}
          </div>
          {showFix && topWhy === PTR && (
            <ol className="mt-2 ml-4 list-decimal space-y-1 pl-4">
              <li>
                In your DNS, add an A record (not proxied) like{" "}
                <code className="font-mono text-foreground">
                  mx-check.yourdomain.com
                </code>{" "}
                pointing to this server's IP.
              </li>
              <li>
                Ask your host to set the IP's reverse DNS (PTR) to that same
                name.
              </li>
              <li>
                Set{" "}
                <code className="font-mono text-foreground">MAILBOX_HELO</code>{" "}
                to that name and redeploy.
              </li>
            </ol>
          )}
        </div>
      )}
    </div>
  )
}

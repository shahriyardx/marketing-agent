"use client"

import { trpc } from "@/lib/trpc/client"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { timeAgo } from "./contacts/status"

const REASON: Record<string, string> = {
  failed: "Failed",
  rate_limited: "Rate limited",
  cancelled: "Stopped",
}

const fmt = (n: number) => n.toLocaleString()

/** Overview: sends running now, and stopped sends that can carry on. */
export function SendJobsPanel() {
  const utils = trpc.useUtils()
  const { data } = trpc.sends.overview.useQuery(undefined, {
    refetchInterval: (q) => (q.state.data?.running.length ? 2000 : 15000),
  })
  const refresh = () => {
    utils.sends.overview.invalidate()
    utils.sends.list.invalidate()
  }
  const resume = trpc.sends.resume.useMutation({ onSettled: refresh })
  const cancel = trpc.sends.cancel.useMutation({ onSuccess: refresh })
  const dismiss = trpc.sends.dismiss.useMutation({ onSuccess: refresh })

  const running = data?.running ?? []
  const stopped = data?.stopped ?? []
  if (running.length + stopped.length === 0) return null

  return (
    <section className="flex flex-col overflow-hidden rounded-xl border bg-card">
      <div className="flex h-11 items-center border-b px-4">
        <h2 className="font-heading text-sm font-semibold">Sends</h2>
      </div>
      <ol>
        {running.map((j) => {
          const done = j.sent + j.failed
          return (
            <li
              key={j.id}
              className="flex items-center gap-3 border-b border-border/60 px-4 py-2.5 last:border-0"
            >
              <span
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  j.stalled ? "bg-warning" : "animate-pulse bg-primary",
                )}
              />
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{j.campaignName}</p>
                <p className="text-xs text-muted-foreground">
                  {j.stalled
                    ? "Stopped by a restart · carries on by itself in a moment"
                    : "Sending"}{" "}
                  · {fmt(done)} of {fmt(j.total)}
                  {j.failed ? ` · ${fmt(j.failed)} failed` : ""}
                </p>
                <div className="mt-1.5 h-1 w-full max-w-xs overflow-hidden rounded-full bg-border">
                  <div
                    className="h-full bg-primary transition-[width] duration-500"
                    style={{
                      width: `${j.total ? Math.min(100, (done / j.total) * 100) : 0}%`,
                    }}
                  />
                </div>
              </div>
              <Button
                variant="outline"
                size="sm"
                disabled={cancel.isPending}
                onClick={() => cancel.mutate({ id: j.id })}
              >
                Stop
              </Button>
            </li>
          )
        })}
        {stopped.map((j) => (
          <li
            key={j.id}
            className="flex items-center gap-3 border-b border-border/60 px-4 py-2.5 last:border-0"
          >
            <span
              className={cn(
                "size-2 shrink-0 rounded-full",
                j.status === "cancelled" ? "bg-muted-foreground" : "bg-warning",
              )}
            />
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium">{j.campaignName}</p>
              <p className="truncate text-xs text-muted-foreground">
                {REASON[j.status] ?? j.status}{" "}
                {timeAgo(j.finishedAt ?? j.updatedAt)} · {fmt(j.sent)} of{" "}
                {fmt(j.total)} sent
                {j.error ? ` · ${j.error}` : ""}
              </p>
              {resume.error && resume.variables?.id === j.id && (
                <p className="text-xs text-destructive">
                  {resume.error.message}
                </p>
              )}
            </div>
            <Button
              variant="ghost"
              size="sm"
              disabled={dismiss.isPending}
              onClick={() => dismiss.mutate({ id: j.id })}
            >
              Dismiss
            </Button>
            <Button
              variant="accent"
              size="sm"
              disabled={resume.isPending}
              onClick={() => resume.mutate({ id: j.id })}
            >
              {resume.isPending && resume.variables?.id === j.id
                ? "Resuming…"
                : "Resume"}
            </Button>
          </li>
        ))}
      </ol>
    </section>
  )
}

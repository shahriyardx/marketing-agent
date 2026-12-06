import { syncSuppressions } from "@/lib/mailgun-suppressions"
import { prisma } from "@/lib/prisma"
import { prepareSend, runSendJob } from "@/lib/send-job"

const TICK_MS = 30_000
// A running job writes progress every few seconds (each Mailgun call times
// out after 30s). No update for this long = the app stopped mid-send.
const STALE_MS = 2 * 60 * 1000

// Jobs this process is preparing or sending; never resumed from here even if
// a slow block-list sync makes them look stale.
const active = new Set<string>()
const launch = (id: string) => {
  active.add(id)
  void runSendJob(id).finally(() => active.delete(id))
}

// Carries on with sends cut off by a restart or redeploy. Each job skips
// whoever it already reached, so nobody gets it twice (except the few that
// were in flight when the app stopped).
export async function resumeStoppedSends() {
  const stopped = await prisma.sendJob.findMany({
    where: {
      status: "running",
      updatedAt: { lt: new Date(Date.now() - STALE_MS) },
    },
    select: { id: true, updatedAt: true },
  })

  for (const { id, updatedAt } of stopped) {
    if (active.has(id)) continue
    // Claim it (bumps updatedAt) so another app instance doesn't also resume.
    const { count } = await prisma.sendJob.updateMany({
      where: { id, status: "running", updatedAt },
      data: { error: null },
    })
    if (count === 0) continue

    // Block lists may have changed while the app was down.
    const sync = await syncSuppressions().catch((e) => ({
      errors: [e instanceof Error ? e.message : "sync failed"],
    }))
    if (sync.errors.length > 0) {
      await prisma.sendJob.update({
        where: { id },
        data: {
          status: "failed",
          error: `Stopped by a restart, and could not read Mailgun block lists to carry on (${sync.errors.join("; ")}). Send again; people who got it are skipped.`,
          finishedAt: new Date(),
        },
      })
      continue
    }
    console.log(`send scheduler: resuming send ${id}`)
    launch(id)
  }
}

// Starts scheduled send jobs once they are due. Runs inside the app server
// (started from src/instrumentation.ts). A send due while the app was down
// starts as soon as it is back up.
export async function startDueSends() {
  const due = await prisma.sendJob.findMany({
    where: { status: "scheduled", scheduledAt: { lte: new Date() } },
    orderBy: { scheduledAt: "asc" },
    select: { id: true },
  })

  for (const { id } of due) {
    // Claim it first so two app instances never both start it.
    const { count } = await prisma.sendJob.updateMany({
      where: { id, status: "scheduled" },
      data: { status: "running" },
    })
    if (count === 0) continue
    active.add(id)

    const job = await prisma.sendJob.findUniqueOrThrow({ where: { id } })
    try {
      // Re-check now: block lists, the campaign and the list may have changed.
      const { total } = await prepareSend(job)
      await prisma.sendJob.update({ where: { id }, data: { total } })
    } catch (e) {
      await prisma.sendJob.update({
        where: { id },
        data: {
          status: "failed",
          error: e instanceof Error ? e.message : "Could not start",
          finishedAt: new Date(),
        },
      })
      active.delete(id)
      continue
    }
    launch(id)
  }
}

export function startSendScheduler() {
  // Dev hot-reload can load this module again; keep one timer per process.
  const g = globalThis as { __sendScheduler?: boolean }
  if (g.__sendScheduler) return
  g.__sendScheduler = true

  const run = () =>
    Promise.all([startDueSends(), resumeStoppedSends()]).catch((e) =>
      console.error("send scheduler:", e),
    )
  void run()
  setInterval(run, TICK_MS)
}

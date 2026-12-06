import { prisma } from "@/lib/prisma"
import type { Prisma } from "../../generated/prisma/client"
import { CHECK_BATCH, CHECK_EVERY_MS, verifyContacts } from "@/lib/email-check"
import { checkMailboxes, MAILBOX_EVERY_MS } from "@/lib/mailbox-check"
import { checkCanSend, prepareSend, runSendJob } from "@/lib/send-job"

const TICK_MS = 30_000
// A running job writes progress every few seconds (each Mailgun call times
// out after 30s). No update for this long = the app stopped mid-send.
export const STALE_MS = 2 * 60 * 1000

// Jobs this process is preparing or sending; never resumed from here even if
// a slow block-list sync makes them look stale. On globalThis: Next loads this
// module separately for instrumentation and for API routes.
const g = globalThis as { __activeSends?: Set<string> }
g.__activeSends ??= new Set<string>()
const active = g.__activeSends
export const launch = (id: string) => {
  active.add(id)
  void runSendJob(id).finally(() => active.delete(id))
}

/**
 * Claims a stopped job (matching `from`) and carries on with it after the
 * same checks as a new send (Mailgun account on, not rate limited, block
 * lists read). The job skips whoever it already reached, so nobody gets it
 * twice (except the few in flight when it stopped). Returns an error or null.
 */
export async function resumeSend(
  id: string,
  from: Prisma.SendJobWhereInput,
): Promise<string | null> {
  if (active.has(id)) return "This send is already running"
  // Claim it (bumps updatedAt) so another app instance doesn't also resume.
  const { count } = await prisma.sendJob.updateMany({
    where: {
      AND: [
        { id },
        from,
        // Its last sender has finished (finishedAt), or is long gone (stale).
        // A just-stopped job whose sender hasn't noticed yet matches neither,
        // so two senders never run the same job.
        {
          OR: [
            { finishedAt: { not: null } },
            { updatedAt: { lt: new Date(Date.now() - STALE_MS) } },
          ],
        },
      ],
    },
    data: { status: "running", error: null, finishedAt: null },
  })
  if (count === 0)
    return "This send can't be resumed right now. If you just stopped it, wait a few seconds."
  active.add(id)

  const job = await prisma.sendJob.findUniqueOrThrow({ where: { id } })
  try {
    await checkCanSend(job.campaignId)
  } catch (e) {
    const error = e instanceof Error ? e.message : "Could not resume"
    await prisma.sendJob.update({
      where: { id },
      data: { status: "failed", error, finishedAt: new Date() },
    })
    active.delete(id)
    return error
  }
  launch(id)
  return null
}

// Carries on with sends cut off by a restart or redeploy.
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
    const error = await resumeSend(id, { status: "running", updatedAt })
    if (!error) console.log(`send scheduler: resumed send ${id}`)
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

  // Free address check of new / not yet checked contacts, a batch a round.
  // A round still going when the next is due is skipped (verifyContacts).
  const check = () =>
    verifyContacts({ limit: CHECK_BATCH }).catch((e) =>
      console.error("address check:", e),
    )
  void check()
  setInterval(check, CHECK_EVERY_MS)

  // Then ask each address's mail server if the mailbox exists (slow).
  const ask = () =>
    checkMailboxes().catch((e) => console.error("mailbox check:", e))
  setInterval(ask, MAILBOX_EVERY_MS)
}

import { z } from "zod"
import { TRPCError } from "@trpc/server"
import { prepareSend, SendError } from "@/lib/send-job"
import { launch, resumeSend, STALE_MS } from "@/lib/send-scheduler"
import { protectedProcedure, router } from "../init"

const STOPPED = ["failed", "rate_limited", "cancelled"]

export const sendsRouter = router({
  start: protectedProcedure
    .input(
      z.object({
        campaignId: z.string(),
        // Either explicit ids, or a filter meaning "everyone matching".
        contactIds: z.array(z.string()).max(50000).optional(),
        filter: z
          .object({
            search: z.string(),
            campaignFilter: z.string(),
            listId: z.string().nullish(),
          })
          .optional(),
        skipAlreadySent: z.boolean().default(true),
        // omitted => send now
        scheduledAt: z.date().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!input.contactIds?.length && !input.filter)
        throw new TRPCError({ code: "BAD_REQUEST", message: "No contacts" })

      if (
        input.scheduledAt &&
        input.scheduledAt.getTime() < Date.now() - 60_000
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Pick a time in the future",
        })

      const recipients = {
        campaignId: input.campaignId,
        contactIds: input.contactIds ?? [],
        search: input.filter?.search ?? null,
        campaignFilter: input.filter?.campaignFilter ?? null,
        listId: input.filter?.listId ?? null,
        skipAlreadySent: input.skipAlreadySent,
      }
      // Checked now so mistakes show up straight away; a scheduled send is
      // checked again (and recounted) when it starts.
      let prepared: Awaited<ReturnType<typeof prepareSend>>
      try {
        prepared = await prepareSend(recipients, input.scheduledAt)
      } catch (e) {
        if (e instanceof SendError)
          throw new TRPCError({ code: "BAD_REQUEST", message: e.message })
        throw e
      }
      const { campaign, total } = prepared

      const job = await ctx.prisma.sendJob.create({
        data: {
          ...recipients,
          campaignName: campaign.name,
          total,
          ...(input.scheduledAt
            ? { status: "scheduled", scheduledAt: input.scheduledAt }
            : {}),
        },
      })

      // Runs in the background; progress is polled via `list`. Scheduled
      // jobs are started by send-scheduler.ts.
      if (!input.scheduledAt) launch(job.id)
      return { jobId: job.id, total }
    }),

  list: protectedProcedure.query(async ({ ctx }) => {
    // contactIds can be huge; the UI doesn't need them
    const [scheduled, recent] = await Promise.all([
      ctx.prisma.sendJob.findMany({
        where: { status: "scheduled" },
        orderBy: { scheduledAt: "asc" },
        omit: { contactIds: true },
      }),
      ctx.prisma.sendJob.findMany({
        where: { dismissed: false, status: { not: "scheduled" } },
        orderBy: { createdAt: "desc" },
        take: 5,
        omit: { contactIds: true },
      }),
    ])
    return [...scheduled, ...recent].map((j) => ({
      ...j,
      errors: (j.errors ?? []) as { email: string; error: string }[],
    }))
  }),

  cancel: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      // Not started yet: done straight away.
      await ctx.prisma.sendJob.updateMany({
        where: { id: input.id, status: "scheduled" },
        data: { status: "cancelled", finishedAt: new Date() },
      })
      // Sending: its sender sees this after the current batch and sets
      // finishedAt itself (see runSendJob); Resume waits for that.
      await ctx.prisma.sendJob.updateMany({
        where: { id: input.id, status: "running" },
        data: { status: "cancelled" },
      })
    }),

  // For the overview: sends running now, and sends that stopped before
  // reaching everyone (failed, rate limited, cancelled) so they can resume.
  overview: protectedProcedure.query(async ({ ctx }) => {
    const rows = await ctx.prisma.sendJob.findMany({
      where: {
        OR: [
          { status: "running" },
          {
            status: { in: STOPPED },
            dismissed: false,
            updatedAt: { gte: new Date(Date.now() - 30 * 86400000) },
          },
        ],
      },
      orderBy: { createdAt: "desc" },
      take: 20,
      omit: { contactIds: true, errors: true },
    })
    const staleBefore = Date.now() - STALE_MS
    return {
      running: rows
        .filter((j) => j.status === "running")
        // no progress for a while: the app restarted, auto-resume picks it up
        .map((j) => ({ ...j, stalled: j.updatedAt.getTime() < staleBefore })),
      stopped: rows.filter(
        (j) => j.status !== "running" && j.sent + j.failed < j.total,
      ),
    }
  }),

  // Carries on with a stopped send; skips whoever it already reached.
  resume: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input }) => {
      const error = await resumeSend(input.id, { status: { in: STOPPED } })
      if (error) throw new TRPCError({ code: "BAD_REQUEST", message: error })
    }),

  dismiss: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) =>
      ctx.prisma.sendJob.update({
        where: { id: input.id },
        data: { dismissed: true },
      }),
    ),
})

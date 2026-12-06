import { z } from "zod"
import {
  BLOCKED_FILTERS,
  buildContactWhere,
  type ContactStatus,
  STATUS_TABS,
} from "@/lib/contact-filter"
import {
  CHECK_BATCH,
  checksPaused,
  forgetBouncingDomains,
  setChecksPaused,
  verifyContacts,
} from "@/lib/email-check"
import { syncSuppressions } from "@/lib/mailgun-suppressions"
import { mailboxCheckState, mailboxTodo } from "@/lib/mailbox-check"
import { protectedProcedure, router } from "../init"

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export const contactsRouter = router({
  // Paginated + filtered on the DB so the browser never holds the full list.
  list: protectedProcedure
    .input(
      z.object({
        page: z.number().int().min(0).default(0),
        pageSize: z.number().int().min(1).max(5000).default(50),
        search: z.string().default(""),
        // "all" | "none" (never sent) | campaign id
        campaignFilter: z.string().default("all"),
        listId: z.string().nullish(),
        status: z.string().default("all"),
      }),
    )
    .query(async ({ ctx, input }) => {
      const where = buildContactWhere(
        input.search,
        input.campaignFilter,
        input.listId,
        input.status,
      )

      const [items, total] = await Promise.all([
        ctx.prisma.contact.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          skip: input.page * input.pageSize,
          take: input.pageSize,
          include: {
            lastCampaignSent: { select: { name: true, color: true } },
          },
        }),
        ctx.prisma.contact.count({ where }),
      ])

      return { items, total }
    }),

  // Counts for the status tabs, under the current search / campaign / list.
  statusCounts: protectedProcedure
    .input(
      z.object({
        search: z.string().default(""),
        campaignFilter: z.string().default("all"),
        listId: z.string().nullish(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const counts = await Promise.all(
        STATUS_TABS.map((t) =>
          ctx.prisma.contact.count({
            where: buildContactWhere(
              input.search,
              input.campaignFilter,
              input.listId,
              t.value,
            ),
          }),
        ),
      )
      return Object.fromEntries(
        STATUS_TABS.map((t, i) => [t.value, counts[i]]),
      ) as Record<ContactStatus, number>
    }),

  // One contact with its lists, for the side panel.
  detail: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(({ ctx, input }) =>
      ctx.prisma.contact.findUnique({
        where: { id: input.id },
        include: {
          lists: {
            include: { list: { select: { id: true, name: true } } },
          },
        },
      }),
    ),

  // Every send attempt for one contact, newest first.
  history: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(({ ctx, input }) =>
      ctx.prisma.emailSend.findMany({
        where: { contactId: input.id },
        orderBy: { createdAt: "desc" },
        take: 200,
        include: { campaign: { select: { color: true } } },
      }),
    ),

  getById: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(({ ctx, input }) => {
      return ctx.prisma.contact.findUnique({
        where: { id: input.id },
      })
    }),

  update: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        firstName: z.string().min(1),
        lastName: z.string().min(1),
        email: z.string().email(),
        phone: z.string().optional(),
      }),
    )
    .mutation(({ ctx, input }) => {
      return ctx.prisma.contact.update({
        where: { id: input.id },
        data: {
          firstName: input.firstName,
          lastName: input.lastName,
          email: input.email,
          phone: input.phone ?? null,
          // check the address again (it may have changed)
          emailCheckedAt: null,
          emailOkAt: null,
          invalidAt: null,
          invalidReason: null,
          riskyReason: null,
          mailboxCheckedAt: null,
          mailboxResult: null,
        },
      })
    }),

  // "Looked at it, the address is fine": send to it, never flag it again.
  // Progress of the background address check (src/lib/email-check.ts).
  checkStatus: protectedProcedure.query(async ({ ctx }) => {
    const [total, checked, last, asked, todo, missing] = await Promise.all([
      ctx.prisma.contact.count(),
      ctx.prisma.contact.count({ where: { emailCheckedAt: { not: null } } }),
      ctx.prisma.contact.aggregate({ _max: { emailCheckedAt: true } }),
      ctx.prisma.contact.count({ where: { mailboxCheckedAt: { not: null } } }),
      mailboxTodo(),
      ctx.prisma.contact.count({
        where: { mailboxResult: "missing", emailOkAt: null },
      }),
    ])
    return {
      total,
      checked,
      paused: await checksPaused(),
      lastCheckedAt: last._max.emailCheckedAt,
      mailbox: { ...mailboxCheckState(), asked, todo, missing },
    }
  }),

  // Pause / resume both background checks; progress is kept.
  setChecksPaused: protectedProcedure
    .input(z.object({ paused: z.boolean() }))
    .mutation(({ input }) => setChecksPaused(input.paused)),

  // Check every address again (except ones a person marked OK), e.g. after
  // more bounces came in. The background check works through them. Also
  // restarts a running or paused check from the start.
  recheckAll: protectedProcedure.mutation(async ({ ctx }) => {
    await setChecksPaused(false)
    const { count } = await ctx.prisma.contact.updateMany({
      where: { emailOkAt: null },
      data: {
        emailCheckedAt: null,
        mailboxCheckedAt: null,
        mailboxResult: null,
      },
    })
    forgetBouncingDomains()
    void verifyContacts({ limit: CHECK_BATCH }).catch(() => {})
    return { queued: count }
  }),

  markEmailOk: protectedProcedure
    .input(z.object({ ids: z.array(z.string()).min(1).max(50000) }))
    .mutation(({ ctx, input }) =>
      ctx.prisma.contact.updateMany({
        where: { id: { in: input.ids } },
        data: {
          emailOkAt: new Date(),
          emailCheckedAt: new Date(),
          invalidAt: null,
          invalidReason: null,
          riskyReason: null,
        },
      }),
    ),

  delete: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) => {
      return ctx.prisma.contact.delete({
        where: { id: input.id },
      })
    }),

  deleteMany: protectedProcedure
    .input(
      z.union([
        z.object({ ids: z.array(z.string()) }),
        // every blocked contact of one kind (Mailgun keeps its own lists, so
        // a re-imported address is marked again on the next sync)
        z.object({
          blocked: z.enum(
            Object.keys(BLOCKED_FILTERS) as [keyof typeof BLOCKED_FILTERS],
          ),
          // the same search, campaign filter and list the page shows
          search: z.string().default(""),
          campaignFilter: z.string().default("all"),
          listId: z.string().nullish(),
        }),
      ]),
    )
    .mutation(({ ctx, input }) => {
      return ctx.prisma.contact.deleteMany({
        where:
          "ids" in input
            ? { id: { in: input.ids } }
            : buildContactWhere(
                input.search,
                input.campaignFilter,
                input.listId,
                input.blocked,
              ),
      })
    }),

  syncBlocked: protectedProcedure.mutation(() => syncSuppressions()),

  importExcel: protectedProcedure
    .input(
      z.object({
        // The client sends large lists in batches of ~2000.
        contacts: z
          .array(
            z.object({
              firstName: z.string().min(1),
              lastName: z.string().optional().default(""),
              email: z.string().min(1, "Email is required"),
              phone: z.string().optional().default(""),
            }),
          )
          .max(3000),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const byEmail = new Map<
        string,
        {
          firstName: string
          lastName: string
          email: string
          phone: string | null
        }
      >()
      let invalid = 0
      for (const c of input.contacts) {
        const email = c.email.trim().toLowerCase()
        if (!EMAIL_RE.test(email)) {
          invalid++
          continue
        }
        if (byEmail.has(email)) continue
        byEmail.set(email, {
          firstName: c.firstName,
          lastName: c.lastName,
          email,
          phone: c.phone || null,
        })
      }

      const { count } = await ctx.prisma.contact.createMany({
        data: [...byEmail.values()],
        skipDuplicates: true,
      })

      return {
        created: count,
        invalid,
        duplicates: input.contacts.length - invalid - count,
      }
    }),
})

import { templateError } from "@/lib/template-check"
import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { protectedProcedure, router } from "../init"

function assertValidTemplate(subject: string, html: string) {
  const problem =
    (templateError(subject) && `Subject: ${templateError(subject)}`) ||
    (templateError(html) && `HTML: ${templateError(html)}`)
  if (problem) throw new TRPCError({ code: "BAD_REQUEST", message: problem })
}

// Optional sender fields. Empty strings are stored as null (= use the
// sending domain's settings).
const sender = {
  fromName: z.string().trim().max(100).optional(),
  fromEmail: z
    .string()
    .trim()
    .regex(/^[a-z0-9._+-]*$/i, "From address: only the part before the @")
    .optional(),
  replyTo: z.union([z.literal(""), z.string().trim().email()]).optional(),
}
const senderData = (input: {
  fromName?: string
  fromEmail?: string
  replyTo?: string
}) => ({
  fromName: input.fromName || null,
  fromEmail: input.fromEmail || null,
  replyTo: input.replyTo || null,
})

export const templatesRouter = router({
  getAll: protectedProcedure.query(({ ctx }) => {
    return ctx.prisma.emailTemplate.findMany({
      orderBy: { updatedAt: "desc" },
      select: {
        id: true,
        name: true,
        subject: true,
        createdAt: true,
        updatedAt: true,
      },
    })
  }),

  getById: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(({ ctx, input }) => {
      return ctx.prisma.emailTemplate.findUnique({
        where: { id: input.id },
      })
    }),

  create: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1),
        subject: z.string().min(1),
        html: z.string().min(1),
        ...sender,
      }),
    )
    .mutation(({ ctx, input }) => {
      assertValidTemplate(input.subject, input.html)
      return ctx.prisma.emailTemplate.create({
        data: {
          name: input.name,
          subject: input.subject,
          html: input.html,
          ...senderData(input),
        },
      })
    }),

  update: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        name: z.string().min(1),
        subject: z.string().min(1),
        html: z.string().min(1),
        ...sender,
      }),
    )
    .mutation(({ ctx, input }) => {
      assertValidTemplate(input.subject, input.html)
      return ctx.prisma.emailTemplate.update({
        where: { id: input.id },
        data: {
          name: input.name,
          subject: input.subject,
          html: input.html,
          ...senderData(input),
        },
      })
    }),

  delete: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      // First set null on linked campaigns and disable them
      await ctx.prisma.campaign.updateMany({
        where: { templateId: input.id },
        data: { templateId: null, enabled: false },
      })

      return ctx.prisma.emailTemplate.delete({
        where: { id: input.id },
      })
    }),
})

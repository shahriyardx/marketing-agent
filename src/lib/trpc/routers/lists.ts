import { z } from "zod"
import { TRPCError } from "@trpc/server"
import { buildContactWhere } from "@/lib/contact-filter"
import type { prisma as db } from "@/lib/prisma"
import { protectedProcedure, router } from "../init"

const PAGE = 5000

// The contacts page filter ("everyone matching").
const filter = z.object({
  search: z.string(),
  campaignFilter: z.string(),
  listId: z.string().nullish(),
  status: z.string().nullish(),
})

/**
 * Matching contact ids, `size` at a time, in id order. Paging by id (not
 * offset) stays correct while memberships change underneath, e.g. when the
 * filter is "not in any list" and we're putting them into lists.
 */
const whereOf = (f: z.infer<typeof filter>) =>
  buildContactWhere(f.search, f.campaignFilter, f.listId, f.status)

async function* idPages(
  prisma: typeof db,
  f: z.infer<typeof filter>,
  size: number,
  limit = Number.POSITIVE_INFINITY,
) {
  const where = whereOf(f)
  let cursor: string | undefined
  let left = limit
  while (left > 0) {
    const rows = await prisma.contact.findMany({
      where: cursor ? { AND: [where, { id: { gt: cursor } }] } : where,
      orderBy: { id: "asc" },
      take: Math.min(size, left),
      select: { id: true },
    })
    if (rows.length === 0) return
    yield rows.map((r) => r.id)
    left -= rows.length
    cursor = rows[rows.length - 1].id
  }
}

// Who to add: ticked contacts, or everyone matching the contacts page filter.
const target = z.union([
  z.object({ contactIds: z.array(z.string()).min(1).max(50000) }),
  z.object({
    filter,
    // only the first N matching contacts
    limit: z.number().int().min(1).optional(),
  }),
])

export const listsRouter = router({
  getAll: protectedProcedure.query(({ ctx }) =>
    ctx.prisma.contactList.findMany({
      orderBy: { createdAt: "desc" },
      include: { _count: { select: { members: true } } },
    }),
  ),

  create: protectedProcedure
    .input(z.object({ name: z.string().trim().min(1) }))
    .mutation(({ ctx, input }) =>
      ctx.prisma.contactList.create({ data: { name: input.name } }),
    ),

  rename: protectedProcedure
    .input(z.object({ id: z.string(), name: z.string().trim().min(1) }))
    .mutation(({ ctx, input }) =>
      ctx.prisma.contactList.update({
        where: { id: input.id },
        data: { name: input.name },
      }),
    ),

  // Deletes the list only; the contacts stay.
  delete: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) =>
      ctx.prisma.contactList.delete({ where: { id: input.id } }),
    ),

  // Adds to an existing list, or to a new one when `newListName` is given.
  addContacts: protectedProcedure
    .input(
      z.object({
        listId: z.string().optional(),
        newListName: z.string().trim().min(1).optional(),
        target,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      let listId = input.listId
      if (input.newListName) {
        listId = (
          await ctx.prisma.contactList.create({
            data: { name: input.newListName },
          })
        ).id
      }
      if (!listId)
        throw new TRPCError({ code: "BAD_REQUEST", message: "Pick a list" })

      let added = 0
      const insert = async (contactIds: string[]) => {
        const { count } = await ctx.prisma.contactListMember.createMany({
          data: contactIds.map((contactId) => ({ listId, contactId })),
          skipDuplicates: true,
        })
        added += count
      }

      if ("contactIds" in input.target) {
        for (let i = 0; i < input.target.contactIds.length; i += PAGE)
          await insert(input.target.contactIds.slice(i, i + PAGE))
      } else {
        for await (const ids of idPages(
          ctx.prisma,
          input.target.filter,
          PAGE,
          input.target.limit,
        ))
          await insert(ids)
        // e.g. how many are still in no list, for "keep adding?"
        const stillMatching = await ctx.prisma.contact.count({
          where: whereOf(input.target.filter),
        })
        return { listId, added, stillMatching }
      }

      return { listId, added }
    }),

  // Splits everyone matching into new lists of `size`: "Batch 1", "Batch 2"...
  // ponytail: one request does all of it; ~400 lists of 1000 takes seconds.
  // Move to a background job if it ever times out.
  split: protectedProcedure
    .input(
      z.object({
        filter,
        size: z.number().int().min(1).max(50000),
        namePrefix: z.string().trim().min(1),
        // stop after this many lists
        maxLists: z.number().int().min(1).optional(),
        // false: change nothing, only say how many contacts and lists
        confirm: z.boolean().default(false),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!input.confirm) {
        const matching = await ctx.prisma.contact.count({
          where: whereOf(input.filter),
        })
        const contacts = input.maxLists
          ? Math.min(matching, input.maxLists * input.size)
          : matching
        const lists = Math.ceil(contacts / input.size)
        const last = contacts % input.size || input.size
        return {
          preview: true as const,
          matching,
          contacts,
          lists,
          note:
            lists === 0
              ? "No contacts match. Nothing to do."
              : `Nothing changed yet. This would put ${contacts} of ${matching} matching contacts into ${lists} new lists ("${input.namePrefix} 1" to "${input.namePrefix} ${lists}")${lists > 1 && last !== input.size ? `, the last one with ${last}` : ""}. Tell the user and call again with confirm: true only after they agree.`,
        }
      }
      const lists: { id: string; name: string; added: number }[] = []
      for await (const ids of idPages(
        ctx.prisma,
        input.filter,
        input.size,
        input.maxLists ? input.maxLists * input.size : undefined,
      )) {
        const name = `${input.namePrefix} ${lists.length + 1}`
        const list = await ctx.prisma.contactList.create({ data: { name } })
        const { count } = await ctx.prisma.contactListMember.createMany({
          data: ids.map((contactId) => ({ listId: list.id, contactId })),
        })
        lists.push({ id: list.id, name, added: count })
      }
      return {
        lists: lists.length,
        contacts: lists.reduce((n, l) => n + l.added, 0),
        // first and last few are enough for a summary
        sample:
          lists.length > 6 ? [...lists.slice(0, 3), ...lists.slice(-3)] : lists,
      }
    }),

  removeContacts: protectedProcedure
    .input(
      z.object({ listId: z.string(), contactIds: z.array(z.string()).min(1) }),
    )
    .mutation(({ ctx, input }) =>
      ctx.prisma.contactListMember.deleteMany({
        where: { listId: input.listId, contactId: { in: input.contactIds } },
      }),
    ),
})

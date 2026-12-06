import { z } from "zod"
import { protectedProcedure, router } from "../init"

// AI apps the signed-in user connected over MCP OAuth (see auth.ts).
export const mcpRouter = router({
  connected: protectedProcedure.query(async ({ ctx }) => {
    const tokens = await ctx.prisma.oauthAccessToken.findMany({
      where: {
        userId: ctx.session.user.id,
        refreshTokenExpiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: "desc" },
      select: {
        clientId: true,
        createdAt: true,
        client: { select: { name: true } },
      },
    })
    // One row per app; tokens are newest first, so the first is the last use.
    const apps = new Map<
      string,
      { clientId: string; name: string; lastUsed: Date }
    >()
    for (const t of tokens)
      if (!apps.has(t.clientId))
        apps.set(t.clientId, {
          clientId: t.clientId,
          name: t.client.name,
          lastUsed: t.createdAt,
        })
    return [...apps.values()]
  }),

  disconnect: protectedProcedure
    .input(z.object({ clientId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const where = { userId: ctx.session.user.id, clientId: input.clientId }
      await ctx.prisma.$transaction([
        ctx.prisma.oauthAccessToken.deleteMany({ where }),
        ctx.prisma.oauthConsent.deleteMany({ where }),
      ])
    }),
})

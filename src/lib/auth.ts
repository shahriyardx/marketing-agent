import { betterAuth } from "better-auth"
import { prismaAdapter } from "better-auth/adapters/prisma"
import { mcp } from "better-auth/plugins"
import { prisma } from "./prisma"

export const auth = betterAuth({
  // The MCP OAuth metadata needs a fixed public URL.
  baseURL: process.env.BETTER_AUTH_URL,
  database: prismaAdapter(prisma, { provider: "postgresql" }),
  emailAndPassword: { enabled: true },
  // OAuth so AI apps (Claude, Cursor...) can connect to /api/mcp: the app
  // registers itself, sends the user here to sign in and click Allow.
  // proxy.ts forces the Allow screen on every authorize request.
  plugins: [
    mcp({
      loginPage: "/",
      resource: `${process.env.BETTER_AUTH_URL}/api/mcp`,
      oidcConfig: {
        loginPage: "/",
        consentPage: "/oauth/consent",
        requirePKCE: true,
        allowPlainCodeChallengeMethod: false,
      },
    }),
  ],
  databaseHooks: {
    user: {
      create: {
        before: async () => {
          const setting = await prisma.appSetting.findUnique({
            where: { key: "registration_enabled" },
          })

          if (setting?.value === "false") {
            return false
          }
        },
      },
    },
  },
})

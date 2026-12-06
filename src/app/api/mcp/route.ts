import { auth } from "@/lib/auth"
import { callTool, listTools } from "@/lib/mcp-tools"
import { prisma } from "@/lib/prisma"
import type { Context } from "@/lib/trpc/context"
import { appRouter } from "@/lib/trpc/routers/_app"

// MCP server (Streamable HTTP, stateless, JSON responses). Tools only.
// Auth: OAuth access tokens from the Better Auth mcp plugin (see auth.ts).
// API keys are not accepted here: they live on WordPress sites and must not
// be able to send email or delete contacts.

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"]

type RpcRequest = {
  jsonrpc: "2.0"
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

const reply = (id: RpcRequest["id"], result: unknown) =>
  Response.json({ jsonrpc: "2.0", id, result })
const fail = (id: RpcRequest["id"], code: number, message: string) =>
  Response.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } })

/** The signed-in user behind the request's OAuth token, or null. */
async function tokenUser(request: Request) {
  const token = await auth.api.getMcpSession({ headers: request.headers })
  // getMcpSession doesn't check expiry itself.
  if (!token?.userId || new Date(token.accessTokenExpiresAt) < new Date())
    return null
  return prisma.user.findUnique({ where: { id: token.userId } })
}

export async function POST(request: Request) {
  const user = await tokenUser(request)
  if (!user) {
    const origin = new URL(request.url).origin
    const metadata = `${process.env.BETTER_AUTH_URL ?? origin}/.well-known/oauth-protected-resource`
    return Response.json(
      { error: "Sign in required" },
      {
        status: 401,
        headers: {
          "WWW-Authenticate": `Bearer resource_metadata="${metadata}"`,
          "Access-Control-Expose-Headers": "WWW-Authenticate",
        },
      },
    )
  }

  let msg: RpcRequest
  try {
    msg = await request.json()
  } catch {
    return fail(null, -32700, "Parse error")
  }
  if (Array.isArray(msg) || typeof msg?.method !== "string")
    return fail(null, -32600, "Invalid request")

  // Notifications (no id) need no answer.
  if (msg.id === undefined) return new Response(null, { status: 202 })

  switch (msg.method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? "")
      return reply(msg.id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked)
          ? asked
          : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "marketing-agent", version: "1.0.0" },
        instructions:
          "Email marketing app: contacts, lists, templates, campaigns (template + sending domain) and sends through Mailgun. Ask the user before sending email or deleting data.",
      })
    }
    case "ping":
      return reply(msg.id, {})
    case "tools/list":
      return reply(msg.id, { tools: listTools() })
    case "tools/call": {
      const name = String(msg.params?.name ?? "")
      const args = msg.params?.arguments as Record<string, unknown> | undefined
      // The token's user acts as if signed in to the dashboard.
      const caller = appRouter.createCaller({
        prisma,
        session: { user } as NonNullable<Context["session"]>,
      })
      try {
        return reply(msg.id, await callTool(name, args, caller))
      } catch (e) {
        return fail(msg.id, -32602, e instanceof Error ? e.message : String(e))
      }
    }
    default:
      return fail(msg.id, -32601, `Method not found: ${msg.method}`)
  }
}

// Stateless server: no SSE stream, no sessions to end.
export function GET() {
  return new Response("Method Not Allowed", {
    status: 405,
    headers: { Allow: "POST" },
  })
}
export const DELETE = GET

import { validateApiRequest } from "@/lib/api-auth"
import { callTool, listTools } from "@/lib/mcp-tools"
import { prisma } from "@/lib/prisma"
import type { Context } from "@/lib/trpc/context"
import { appRouter } from "@/lib/trpc/routers/_app"

// MCP server (Streamable HTTP, stateless, JSON responses). Tools only.
// Auth: the same API keys as /api/v1 — "Authorization: Bearer <key>".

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

export async function POST(request: Request) {
  const auth = await validateApiRequest(request)
  if (!auth.valid)
    return Response.json(
      { error: auth.error },
      {
        status: 401,
        headers: { "WWW-Authenticate": 'Bearer realm="marketing-agent"' },
      },
    )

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
      // An API key acts as a signed-in user for the dashboard's procedures.
      const caller = appRouter.createCaller({
        prisma,
        session: { user: { name: "API key" } } as NonNullable<
          Context["session"]
        >,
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

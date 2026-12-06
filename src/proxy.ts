import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"

export function proxy(request: NextRequest) {
  // MCP OAuth: always show the Allow screen. Without it, any site could send a
  // signed-in user through authorize and get a token without them noticing.
  if (request.nextUrl.pathname === "/api/auth/mcp/authorize") {
    if (request.nextUrl.searchParams.get("prompt") === "consent")
      return NextResponse.next()
    const url = request.nextUrl.clone()
    url.searchParams.set("prompt", "consent")
    return NextResponse.redirect(url)
  }

  if (!request.nextUrl.pathname.startsWith("/api/v1")) {
    return NextResponse.next()
  }

  // CORS headers for all origins
  const headers: Record<string, string> = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
  }

  // Handle preflight
  if (request.method === "OPTIONS") {
    return new NextResponse(null, { status: 204, headers })
  }

  const header = request.headers.get("authorization")
  if (!header?.startsWith("Bearer ")) {
    return NextResponse.json(
      { error: "Missing Authorization header. Use: Bearer <api_key>" },
      { status: 401, headers },
    )
  }

  const response = NextResponse.next()
  for (const [key, value] of Object.entries(headers)) {
    response.headers.set(key, value)
  }
  return response
}

export const config = {
  matcher: ["/api/v1/:path*", "/api/auth/mcp/authorize"],
}

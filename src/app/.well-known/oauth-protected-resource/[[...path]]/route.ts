import { oAuthProtectedResourceMetadata } from "better-auth/plugins"
import { auth } from "@/lib/auth"

// Says which OAuth server protects /api/mcp. Served at the root and at
// /.well-known/oauth-protected-resource/api/mcp; clients try both.
export const GET = oAuthProtectedResourceMetadata(auth)

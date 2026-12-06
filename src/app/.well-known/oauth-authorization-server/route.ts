import { oAuthDiscoveryMetadata } from "better-auth/plugins"
import { auth } from "@/lib/auth"

// OAuth server metadata, read by AI apps before they connect to /api/mcp.
export const GET = oAuthDiscoveryMetadata(auth)

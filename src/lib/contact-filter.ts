// Contacts that may be emailed: not unsubscribed, bounced, complained or
// found invalid by the free address check (src/lib/email-check.ts).
export const SENDABLE = {
  unsubscribedAt: null,
  bouncedAt: null,
  complainedAt: null,
  invalidAt: null,
}

// Filters that list contacts Mailgun blocks; each can be deleted in bulk.
export const BLOCKED_FILTERS = {
  blocked: "Blocked (any reason)",
  unsubscribed: "Unsubscribed",
  bounced: "Bounced",
  complained: "Marked as spam",
  invalid: "Invalid address",
} as const

const BLOCKED_WHERE = {
  blocked: {
    OR: [
      { unsubscribedAt: { not: null } },
      { bouncedAt: { not: null } },
      { complainedAt: { not: null } },
      { invalidAt: { not: null } },
    ],
  },
  unsubscribed: { unsubscribedAt: { not: null } },
  bounced: { bouncedAt: { not: null } },
  complained: { complainedAt: { not: null } },
  // flagged by the address check only (already-bounced ones stay in Bounced)
  invalid: {
    invalidAt: { not: null },
    unsubscribedAt: null,
    bouncedAt: null,
    complainedAt: null,
  },
}

// Contacts who already got this campaign (for "skip already sent").
export const alreadySent = (campaignId: string) => ({
  sends: { some: { campaignId, status: "sent" } },
})

export const STATUS_TABS = [
  { value: "all", label: "All" },
  { value: "sendable", label: "Can receive" },
  { value: "unsubscribed", label: "Unsubscribed" },
  { value: "bounced", label: "Bounced" },
  { value: "complained", label: "Spam" },
  { value: "invalid", label: "Likely bounce" },
  { value: "risky", label: "Risky" },
] as const
export type ContactStatus = (typeof STATUS_TABS)[number]["value"]

function statusWhere(status: string | null | undefined) {
  if (status === "sendable") return SENDABLE
  // still sent to, but the address check flagged it
  if (status === "risky") return { ...SENDABLE, riskyReason: { not: null } }
  if (status && status in BLOCKED_WHERE)
    return BLOCKED_WHERE[status as keyof typeof BLOCKED_WHERE]
  return {}
}

// `listId` value that means "contacts in no list at all".
export const NO_LIST = "none"

// Shared by the contacts list and bulk sends so "all matching" means the same.
// `campaignFilter`: "all" | "none" | "sent" | campaign id (older saved jobs may
// also hold a BLOCKED_FILTERS key). `status`: a STATUS_TABS value.
export function buildContactWhere(
  search: string,
  campaignFilter: string,
  listId?: string | null,
  status?: string | null,
) {
  const q = search.trim()
  const campaign =
    campaignFilter in BLOCKED_WHERE
      ? statusWhere(campaignFilter)
      : campaignFilter === "none"
        ? { sends: { none: { status: "sent" } } }
        : campaignFilter === "sent"
          ? { sends: { some: { status: "sent" } } }
          : campaignFilter !== "all"
            ? {
                sends: { some: { campaignId: campaignFilter, status: "sent" } },
              }
            : {}
  return {
    AND: [
      listId === NO_LIST
        ? { lists: { none: {} } }
        : listId
          ? { lists: { some: { listId } } }
          : {},
      campaign,
      statusWhere(status),
      q
        ? {
            OR: [
              { firstName: { contains: q, mode: "insensitive" as const } },
              { lastName: { contains: q, mode: "insensitive" as const } },
              { email: { contains: q, mode: "insensitive" as const } },
              { phone: { contains: q, mode: "insensitive" as const } },
            ],
          }
        : {},
    ],
  }
}

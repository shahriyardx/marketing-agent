import { z } from "zod"
import { appRouter } from "@/lib/trpc/routers/_app"

// MCP tools are the dashboard's own tRPC procedures, so an AI goes through the
// same checks as a person (blocked contacts skipped, templates validated...).
// Only procedures listed here are exposed. Left out on purpose: API keys,
// Mailgun keys, registration settings and file imports.

type Tool = {
  description: string
  /** changes or deletes data */
  destructive?: boolean
  /** sends real email */
  sends?: boolean
}

const FILTER_HELP =
  'search: text matched against name/email/phone. campaignFilter: "all", "none" (never got any campaign), "sent" (got at least one) or a campaign id (got that campaign). listId: a list id, "none" (contacts in no list) or null (any).'

const TOOLS: Record<string, Tool> = {
  // ---- contacts
  "contacts.list": {
    description: `Search and page through contacts, newest first. Returns { items, total }. Keep pageSize small (50-200) unless you need more. ${FILTER_HELP} status: "all", "sendable", "unsubscribed", "bounced", "complained" or "invalid" (likely bounce or risky address; not sent to until marked OK).`,
  },
  "contacts.statusCounts": {
    description: `Count contacts per status (all, sendable, unsubscribed, bounced, complained, invalid = likely bounce or risky) under a filter. ${FILTER_HELP}`,
  },
  "contacts.detail": {
    description: "One contact by id, with the lists it is in.",
  },
  "contacts.history": {
    description:
      "Every email sent (or failed) to one contact, newest first, max 200.",
  },
  "contacts.importExcel": {
    description:
      "Add contacts (max 3000 per call). Duplicate emails and invalid emails are skipped. Returns { created, invalid, duplicates }.",
    destructive: true,
  },
  "contacts.update": {
    description: "Edit one contact. All of firstName, lastName, email needed.",
    destructive: true,
  },
  "contacts.delete": {
    description: "Delete one contact for good.",
    destructive: true,
  },
  "contacts.deleteMany": {
    description:
      'Delete contacts for good. Either { ids: [...] }, or every blocked contact of one kind: { blocked: "blocked" | "unsubscribed" | "bounced" | "complained" | "invalid", search, campaignFilter, listId }.',
    destructive: true,
  },
  "contacts.markEmailOk": {
    description:
      'Mark addresses as checked by a person and fine: "likely bounce" ones (invalid or risky) are sent to again, and the free address check never flags them again. Ask the user first.',
    destructive: true,
  },
  "contacts.syncBlocked": {
    description:
      "Pull unsubscribes, bounces and spam complaints from Mailgun and mark those contacts. Returns counts and per-domain errors.",
  },

  // ---- lists
  "lists.getAll": { description: "All contact lists with member counts." },
  "lists.create": { description: "Create an empty list.", destructive: true },
  "lists.rename": { description: "Rename a list.", destructive: true },
  "lists.delete": {
    description: "Delete a list. Its contacts are kept.",
    destructive: true,
  },
  "lists.addContacts": {
    description: `Add contacts to a list. Give listId, or newListName to create one. target is { contactIds: [...] }, or { filter: { search, campaignFilter, listId, status }, limit? } for everyone matching (limit = only the first N). No ids needed with a filter. With a filter it returns stillMatching: how many still match afterwards (e.g. still in no list); tell the user. ${FILTER_HELP}`,
    destructive: true,
  },
  "lists.split": {
    description: `Split everyone matching a filter into new lists of \`size\` contacts, named "<namePrefix> 1", "<namePrefix> 2"... maxLists stops early. Without confirm it changes nothing and returns how many contacts match and how many lists it would make: tell the user both numbers and wait for a yes, then call again with the same input plus confirm: true. Done on the server in one call, also for hundreds of thousands of contacts. Example: everyone not in any list into lists of 1000 = { filter: { search: "", campaignFilter: "all", listId: "none" }, size: 1000, namePrefix: "Batch" }. ${FILTER_HELP} status: "all", "sendable", "unsubscribed", "bounced", "complained" or "invalid" (likely bounce or risky address; not sent to until marked OK).`,
    destructive: true,
  },
  "lists.removeContacts": {
    description: "Remove contacts from a list. The contacts are kept.",
    destructive: true,
  },

  // ---- templates
  "templates.getAll": {
    description: "All email templates (no HTML; use templates.getById).",
  },
  "templates.getById": { description: "One template with its HTML." },
  "templates.create": {
    description:
      "Create an email template. subject and html are Handlebars: {{name}}, {{first_name}}, {{last_name}}, {{email}}, {{phone}}, {{message}}. Put %unsubscribe_url% in an <a href> for the unsubscribe link. fromEmail is only the part before the @.",
    destructive: true,
  },
  "templates.update": {
    description: "Replace a template. Same rules as templates.create.",
    destructive: true,
  },
  "templates.delete": { description: "Delete a template.", destructive: true },

  // ---- campaigns
  "campaigns.getAll": {
    description:
      "All campaigns with template, sending domain, enabled flag and how many emails were sent. A campaign = template + sending domain.",
  },
  "campaigns.create": {
    description:
      "Create a campaign from a templateId and a mailgunAccountId (see mailgun.getAll).",
    destructive: true,
  },
  "campaigns.update": { description: "Edit a campaign.", destructive: true },
  "campaigns.toggle": {
    description:
      "Enable or disable a campaign. Enabled campaigns are sent automatically to new contacts that arrive through the API / WordPress plugin.",
    destructive: true,
  },
  "campaigns.delete": { description: "Delete a campaign.", destructive: true },

  // ---- sending
  "sends.start": {
    description: `Send a campaign by email, now or later. Give contactIds, or filter { search, campaignFilter, listId } for everyone matching. ${FILTER_HELP} Unsubscribed, bounced and complained contacts are always skipped. skipAlreadySent (default true) skips people who already got this campaign. scheduledAt: ISO date-time to send later; leave out to send now. Returns { jobId, total }. Check with the user before sending.`,
    destructive: true,
    sends: true,
  },
  "sends.list": {
    description:
      "Scheduled sends plus the 5 most recent sends, with progress (sent, failed, total) and errors.",
  },
  "sends.cancel": {
    description: "Cancel a running or scheduled send.",
    destructive: true,
  },

  // ---- sending domains
  "mailgun.getAll": {
    description:
      "Sending domains (Mailgun accounts). API keys are masked. Use the id as mailgunAccountId.",
  },
  "mailgun.unsubscribeTracking": {
    description:
      "Is Mailgun's unsubscribe link tracking on for a sending domain?",
  },
  "mailgun.enableUnsubscribeTracking": {
    description: "Turn on Mailgun unsubscribe link tracking for a domain.",
    destructive: true,
  },
}

type Procedure = {
  _def: { type: "query" | "mutation"; inputs: z.ZodType[] }
}
const procedures = appRouter._def.procedures as unknown as Record<
  string,
  Procedure
>

const toName = (path: string) => path.replace(".", "_")

function inputSchema(path: string) {
  const input = procedures[path]._def.inputs[0]
  if (!input) return { type: "object", properties: {} }
  const schema = z.toJSONSchema(input, {
    io: "input",
    unrepresentable: "any",
    // Dates travel as ISO strings; see callTool.
    override: (ctx) => {
      if (ctx.zodSchema._zod.def.type === "date")
        Object.assign(ctx.jsonSchema, { type: "string", format: "date-time" })
    },
  })
  // MCP wants an object at the top, also for unions (anyOf).
  return { ...schema, type: "object" }
}

export function listTools() {
  return Object.entries(TOOLS).map(([path, t]) => ({
    name: toName(path),
    description: t.description,
    inputSchema: inputSchema(path),
    annotations: {
      readOnlyHint: procedures[path]._def.type === "query",
      destructiveHint: !!t.destructive,
      openWorldHint: !!t.sends,
    },
  }))
}

const MAX_TEXT = 200_000

/** Runs a tool. Throws on unknown tools; tRPC errors come back as isError. */
export async function callTool(
  name: string,
  args: Record<string, unknown> | undefined,
  caller: ReturnType<typeof appRouter.createCaller>,
) {
  const path = Object.keys(TOOLS).find((p) => toName(p) === name)
  if (!path) throw new Error(`Unknown tool: ${name}`)

  const input = { ...args }
  if (typeof input.scheduledAt === "string")
    input.scheduledAt = new Date(input.scheduledAt)

  const [group, proc] = path.split(".")
  const fn = (
    caller as unknown as Record<
      string,
      Record<string, (input?: unknown) => Promise<unknown>>
    >
  )[group][proc]
  try {
    const result = procedures[path]._def.inputs.length
      ? await fn(input)
      : await fn()
    let text = JSON.stringify(result ?? null, null, 1)
    if (text.length > MAX_TEXT)
      text = `${text.slice(0, MAX_TEXT)}\n…cut: result too long. Use a smaller pageSize or a filter.`
    return { content: [{ type: "text", text }] }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    return { content: [{ type: "text", text: message }], isError: true }
  }
}

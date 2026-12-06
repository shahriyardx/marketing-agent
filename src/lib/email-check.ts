import { Resolver } from "node:dns/promises"
import disposableList from "disposable-email-domains/index.json"
import disposableWildcards from "disposable-email-domains/wildcard.json"
import { prisma } from "@/lib/prisma"

// Free address check, no email sent. Catches most bad addresses, not all:
// whether one mailbox at a real domain exists (e.g. a made-up Gmail address
// with valid format) only the mail server knows, and asking it directly
// (SMTP probing) gets the server's IP blacklisted, so we don't.
//
//   invalid -> likely bounce; not sent to
//   risky   -> doubtful (typo, role address, lookup failed); not sent to either
//   A person can "Mark as OK" either one (emailOkAt), then it is sent to.

type Verdict = { invalid?: string; risky?: string }

const DISPOSABLE = new Set<string>(disposableList)
const DISPOSABLE_WILDCARDS = disposableWildcards as string[]

// Big providers: bounces there are per mailbox, never "the whole domain".
const PROVIDERS = [
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "ymail.com",
  "hotmail.com",
  "outlook.com",
  "live.com",
  "msn.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "gmx.com",
  "gmx.de",
  "mail.com",
  "yandex.com",
  "zoho.com",
  "yahoo.co.uk",
  "hotmail.co.uk",
]
const PROVIDER_SET = new Set(PROVIDERS)

const ROLE = new Set([
  "admin",
  "administrator",
  "info",
  "support",
  "sales",
  "contact",
  "hello",
  "help",
  "office",
  "team",
  "billing",
  "marketing",
  "noreply",
  "no-reply",
  "donotreply",
  "webmaster",
  "postmaster",
  "hostmaster",
  "abuse",
  "root",
])

const DOMAIN_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const LOCAL_RE = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}$/

/** Mailbox name rules of the big providers; true = can't exist there. */
function breaksProviderRules(local: string, domain: string) {
  const name = local.split("+")[0]
  if (domain === "gmail.com" || domain === "googlemail.com") {
    // letters, numbers and dots; 6-30 characters without the dots
    if (!/^[a-z0-9.]+$/.test(name)) return "Gmail names use only a-z, 0-9 and ."
    const len = name.replaceAll(".", "").length
    if (len < 6 || len > 30) return "Gmail names are 6 to 30 characters"
  }
  if (/^(hotmail|outlook|live|msn)\./.test(domain) && !/^[a-z]/.test(name))
    return "Outlook/Hotmail names start with a letter"
  if (/^(yahoo|ymail)\./.test(domain)) {
    if (!/^[a-z]/.test(name)) return "Yahoo names start with a letter"
    if (name.length < 4 || name.length > 32)
      return "Yahoo names are 4 to 32 characters"
  }
  return null
}

function isDisposable(domain: string) {
  return (
    DISPOSABLE.has(domain) ||
    DISPOSABLE_WILDCARDS.some((w) => domain === w || domain.endsWith(`.${w}`))
  )
}

function editDistance(a: string, b: string) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++)
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
    prev = cur
  }
  return prev[b.length]
}

/** "gmial.com" -> "gmail.com" */
function likelyTypo(domain: string) {
  if (PROVIDER_SET.has(domain)) return null
  return (
    PROVIDERS.find((p) => editDistance(domain, p) <= (p.length > 8 ? 2 : 1)) ??
    null
  )
}

// ---- mail server lookup, cached per domain

const resolver = new Resolver({ timeout: 4000, tries: 2 })
type MxResult = "ok" | "none" | "nodomain" | "unknown"
const g = globalThis as { __mxCache?: Map<string, { r: MxResult; at: number }> }
g.__mxCache ??= new Map()
const mxCache = g.__mxCache
const MX_TTL = 6 * 3600_000

async function lookupMx(domain: string): Promise<MxResult> {
  try {
    const mx = await resolver.resolveMx(domain)
    // RFC 7505 "null MX": the domain says it takes no email
    if (
      mx.length === 0 ||
      mx.every((m) => m.exchange === "" || m.exchange === ".")
    )
      return "none"
    return "ok"
  } catch (e) {
    const code = (e as { code?: string }).code
    if (code === "ENOTFOUND") return "nodomain"
    if (code !== "ENODATA") return "unknown"
    // No MX record: mail goes to the domain's own address, if it has one.
    try {
      await resolver.resolve4(domain)
      return "ok"
    } catch (e2) {
      const c2 = (e2 as { code?: string }).code
      return c2 === "ENODATA" || c2 === "ENOTFOUND" ? "none" : "unknown"
    }
  }
}

async function mailServer(domain: string) {
  const hit = mxCache.get(domain)
  if (hit && Date.now() - hit.at < MX_TTL) return hit.r
  const r = await lookupMx(domain)
  if (r !== "unknown") mxCache.set(domain, { r, at: Date.now() })
  return r
}

// ---- domains that bounce for you

// Not a big provider, at least 3 bounces, and at least half of the contacts
// there that were emailed bounced (e.g. throwaway lab accounts).
const g2 = globalThis as { __badDomains?: { set: Set<string>; at: number } }
const BAD_TTL = 10 * 60_000

/** Next check recomputes the bouncing domains (and sweeps all contacts). */
export function forgetBouncingDomains() {
  g2.__badDomains = undefined
}

/** `fresh`: just recomputed (then already-checked contacts get swept too). */
async function bouncingDomains() {
  if (g2.__badDomains && Date.now() - g2.__badDomains.at < BAD_TTL)
    return { set: g2.__badDomains.set, fresh: false }
  const rows = await prisma.$queryRaw<{ domain: string }[]>`
    SELECT lower(split_part(c.email, '@', 2)) AS domain
    FROM contact c
    WHERE c."bouncedAt" IS NOT NULL
       OR EXISTS (SELECT 1 FROM email_send s WHERE s."contactId" = c.id AND s.status = 'sent')
    GROUP BY 1
    HAVING count(*) FILTER (WHERE c."bouncedAt" IS NOT NULL) >= 3
       AND count(*) FILTER (WHERE c."bouncedAt" IS NOT NULL) * 2 >= count(*)`
  const set = new Set(
    rows.map((r) => r.domain).filter((d) => !PROVIDER_SET.has(d)),
  )
  g2.__badDomains = { set, at: Date.now() }
  return { set, fresh: true }
}

// ---- the check

const COULD_NOT_CHECK = "Could not check the domain (will retry)"

export async function checkEmail(
  email: string,
  badDomains: Set<string>,
): Promise<Verdict> {
  const e = email.trim().toLowerCase()
  const at = e.lastIndexOf("@")
  const local = e.slice(0, at)
  const domain = e.slice(at + 1)
  if (
    at < 1 ||
    !LOCAL_RE.test(local) ||
    local.startsWith(".") ||
    local.endsWith(".") ||
    local.includes("..") ||
    !DOMAIN_RE.test(domain)
  )
    return { invalid: "Not a valid email address" }

  const rule = breaksProviderRules(local, domain)
  if (rule) return { invalid: `Can't exist: ${rule}` }
  if (isDisposable(domain)) return { invalid: "Throwaway email domain" }
  if (badDomains.has(domain))
    return { invalid: "Most of your addresses at this domain bounced" }

  const mx = await mailServer(domain)
  if (mx === "nodomain") return { invalid: "Domain does not exist" }
  if (mx === "none") return { invalid: "Domain can't receive email" }

  const typo = likelyTypo(domain)
  if (typo) return { risky: `Possible typo: did you mean ${typo}?` }
  if (ROLE.has(local.split("+")[0]))
    return { risky: "Shared address (like info@), more likely to complain" }
  if (mx === "unknown") return { risky: COULD_NOT_CHECK }
  return {}
}

async function mapLimit<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>) {
  const out: R[] = new Array(items.length)
  let i = 0
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++
        out[k] = await fn(items[k])
      }
    }),
  )
  return out
}

/** Contacts checked per background round (every 30s, see send-scheduler.ts). */
export const CHECK_BATCH = 10_000

const g3 = globalThis as { __checkRunning?: boolean }

/**
 * Checks contacts not checked yet (all, or just `ids`) and stores the result.
 * Also blocks unchecked-before contacts at domains that turned out to bounce.
 * Returns how many were checked and how many were found invalid.
 */
export async function verifyContacts(opts: { ids?: string[]; limit?: number }) {
  // A background round still going (a big batch can take over 30s): skip
  // this one instead of checking the same contacts twice. Sends (with ids)
  // always run.
  if (!opts.ids) {
    if (g3.__checkRunning) return { checked: 0, invalid: 0 }
    g3.__checkRunning = true
  }
  try {
    return await verifyBatch(opts)
  } finally {
    if (!opts.ids) g3.__checkRunning = false
  }
}

async function verifyBatch(opts: { ids?: string[]; limit?: number }) {
  const { set: bad, fresh } = await bouncingDomains()
  const contacts = await prisma.contact.findMany({
    where: {
      OR: [
        { emailCheckedAt: null },
        // a failed lookup is tried again after an hour
        {
          riskyReason: COULD_NOT_CHECK,
          emailCheckedAt: { lt: new Date(Date.now() - 3600_000) },
        },
      ],
      ...(opts.ids ? { id: { in: opts.ids } } : {}),
    },
    select: { id: true, email: true },
    take: opts.limit,
  })

  const verdicts = await mapLimit(contacts, 20, (c) => checkEmail(c.email, bad))
  const groups = new Map<string, { v: Verdict; ids: string[] }>()
  contacts.forEach((c, i) => {
    const v = verdicts[i]
    const key = `${v.invalid ?? ""}|${v.risky ?? ""}`
    const grp = groups.get(key) ?? { v, ids: [] }
    grp.ids.push(c.id)
    groups.set(key, grp)
  })
  const now = new Date()
  for (const { v, ids } of groups.values())
    await prisma.contact.updateMany({
      where: { id: { in: ids } },
      data: {
        emailCheckedAt: now,
        invalidAt: v.invalid ? now : null,
        invalidReason: v.invalid ?? null,
        riskyReason: v.risky ?? null,
      },
    })

  // Contacts checked before their domain started bouncing.
  if (fresh)
    for (const domain of bad)
      await prisma.contact.updateMany({
        where: {
          email: { endsWith: `@${domain}`, mode: "insensitive" },
          invalidAt: null,
          bouncedAt: null,
          emailOkAt: null,
        },
        data: {
          invalidAt: now,
          invalidReason: "Most of your addresses at this domain bounced",
        },
      })

  return {
    checked: contacts.length,
    invalid: verdicts.filter((v) => v.invalid).length,
  }
}

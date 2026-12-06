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

// Big providers (also typo targets): bounces there are per mailbox, never
// "the whole domain".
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

// Other real email providers: never "a typo of gmail.com", never blocked as a
// whole domain (one bounce there says nothing about the other users).
const OTHER_PROVIDERS = new Set([
  "mailo.com",
  "mailbox.org",
  "posteo.de",
  "web.de",
  "t-online.de",
  "freenet.de",
  "gmx.net",
  "gmx.at",
  "gmx.ch",
  "mail.ru",
  "yandex.ru",
  "orange.fr",
  "free.fr",
  "sfr.fr",
  "laposte.net",
  "libero.it",
  "virgilio.it",
  "tiscali.it",
  "wp.pl",
  "o2.pl",
  "interia.pl",
  "seznam.cz",
  "btinternet.com",
  "sky.com",
  "comcast.net",
  "verizon.net",
  "att.net",
  "cox.net",
  "charter.net",
  "rocketmail.com",
  "rediffmail.com",
  "qq.com",
  "163.com",
  "naver.com",
  "fastmail.com",
  "tutanota.com",
  "tuta.io",
  "pm.me",
  "hey.com",
  "bigpond.com",
  "shaw.ca",
  "rogers.com",
  "telus.net",
  "sympatico.ca",
])
// Country versions: yahoo.fr, hotmail.de, outlook.es, gmx.de...
const PROVIDER_FAMILY =
  /^(yahoo|ymail|hotmail|outlook|live|msn|aol|gmx|icloud)\.[a-z.]+$/

const isRealProvider = (d: string) =>
  PROVIDER_SET.has(d) || OTHER_PROVIDERS.has(d) || PROVIDER_FAMILY.test(d)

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

// Mail servers of temp-mail services. They take mail for hundreds of random
// domains (zefross.com, bulatox.com, ...) that no list keeps up with. A mail
// server whose own domain is on the throwaway list counts too.
const TEMP_MAIL_SERVERS = new Set([
  "wabblywabble.com",
  "wallywatts.com",
  "erinn.biz",
  "beavis99.com",
  "beavis99.net",
  "mailcore.email",
  "mailgenk.com",
  "fex.plus",
  "unblock.news",
])
const isTempMailServer = (host: string) => {
  const d = host.toLowerCase().replace(/\.$/, "").split(".").slice(-2).join(".")
  return TEMP_MAIL_SERVERS.has(d) || isDisposable(d)
}

/** Typing mistakes between two strings; swapped neighbours (ia/ai) count 1. */
function editDistance(a: string, b: string) {
  const d = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) =>
      i === 0 ? j : j === 0 ? i : 0,
    ),
  )
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(
        d[i - 1][j] + 1,
        d[i][j - 1] + 1,
        d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
    }
  return d[a.length][b.length]
}

/**
 * One typing mistake away from a big provider: gmial.com, gmai.com,
 * gmail.con -> gmail.com. Not two: that also hits real providers
 * (mailo.com is two away from gmail.com).
 */
function likelyTypo(domain: string) {
  if (isRealProvider(domain)) return null
  return PROVIDERS.find((p) => editDistance(domain, p) === 1) ?? null
}

// ---- mail server lookup, cached per domain

const resolver = new Resolver({ timeout: 4000, tries: 2 })
type MxResult = "ok" | "none" | "nodomain" | "unknown" | "throwaway"
type MxEntry = { r: MxResult; hosts: string[]; at: number }
const g = globalThis as { __mxCache?: Map<string, MxEntry> }
g.__mxCache ??= new Map()
const mxCache = g.__mxCache
const MX_TTL = 6 * 3600_000

async function lookupMx(
  domain: string,
): Promise<{ r: MxResult; hosts: string[] }> {
  const only = (r: MxResult) => ({ r, hosts: [] })
  try {
    const mx = await resolver.resolveMx(domain)
    // RFC 7505 "null MX": the domain says it takes no email
    if (
      mx.length === 0 ||
      mx.every((m) => m.exchange === "" || m.exchange === ".")
    )
      return only("none")
    const hosts = mx
      .sort((a, b) => a.priority - b.priority)
      .map((m) => m.exchange.toLowerCase())
    return {
      r: hosts.some(isTempMailServer) ? "throwaway" : "ok",
      hosts,
    }
  } catch (e) {
    const code = (e as { code?: string }).code
    if (code === "ENOTFOUND") return only("nodomain")
    if (code !== "ENODATA") return only("unknown")
    // No MX record: mail goes to the domain's own address, if it has one.
    try {
      await resolver.resolve4(domain)
      return { r: "ok", hosts: [domain] }
    } catch (e2) {
      const c2 = (e2 as { code?: string }).code
      return only(c2 === "ENODATA" || c2 === "ENOTFOUND" ? "none" : "unknown")
    }
  }
}

async function mxEntry(domain: string) {
  const hit = mxCache.get(domain)
  if (hit && Date.now() - hit.at < MX_TTL) return hit
  const e = { ...(await lookupMx(domain)), at: Date.now() }
  if (e.r !== "unknown") mxCache.set(domain, e)
  return e
}

async function mailServer(domain: string) {
  return (await mxEntry(domain)).r
}

/** The domain's mail servers, best first (empty if it takes no mail). */
export async function mailHosts(domain: string) {
  const e = await mxEntry(domain)
  return e.r === "ok" ? e.hosts : []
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
    rows.map((r) => r.domain).filter((d) => !isRealProvider(d)),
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
  if (mx === "throwaway")
    return { invalid: "Throwaway email domain (temp-mail server)" }

  const typo = likelyTypo(domain)
  if (typo) return { risky: `Possible typo: did you mean ${typo}?` }
  if (ROLE.has(local.split("+")[0]))
    return { risky: "Shared address (like info@), more likely to complain" }
  if (mx === "unknown") return { risky: COULD_NOT_CHECK }
  return {}
}

// ---- fake sign-up signs (name, address shape, phone)
// Learned from a real list of bounced sign-ups. Each one alone can hit a real
// person now and then (r2d2fan@...), so they only mark "risky": not sent to
// until someone looks and clicks Mark as OK.

const PLACEHOLDER_NAMES = new Set([
  "noname",
  "nobame",
  "nobody",
  "unknown",
  "none",
  "test",
  "asdf",
  "xxx",
  "user",
  "name",
])
// Left-hand keyboard letters, typed as filler: "Dadfa Zdfadf", "Fsfgs".
const KEYBOARD_LEFT = /^[asdfgzxcvqwert]+$/
const KEYBOARD_PAIRS = /(df|sd|fs|fd|cv|zx|xc|gf)/

function fakeName(first: string, last: string) {
  const parts = `${first} ${last}`.toLowerCase().split(/\s+/).filter(Boolean)
  if (parts.some((p) => PLACEHOLDER_NAMES.has(p))) return "Placeholder name"
  if (parts.length > 0 && parts.every((p) => p.length <= 1))
    return "One-letter name"
  if (
    parts.some(
      (p) => p.length >= 4 && KEYBOARD_LEFT.test(p) && KEYBOARD_PAIRS.test(p),
    )
  )
    return "Name looks like keyboard mashing"
  return null
}

const isLetter = (c: string) => c >= "a" && c <= "z"
const isDigit = (c: string) => c >= "0" && c <= "9"

function generatedLooking(email: string) {
  const [rawLocal, domain] = email.toLowerCase().split("@")
  const local = rawLocal.split("+")[0]
  let switches = 0 // letter<->digit changes: t30dlq46hg has 4
  for (let i = 1; i < local.length; i++) {
    const a = local[i - 1]
    const b = local[i]
    if ((isLetter(a) && isDigit(b)) || (isDigit(a) && isLetter(b))) switches++
  }
  if (switches >= 3 || (switches >= 2 && local.length <= 9))
    return "Address looks machine-made (letters and digits mixed)"
  // 5+ consonants in a row (jwxzz, rdftr); "sch" counts as one (schmidt)
  const letters = local.replace(/[^a-z]/g, "").replaceAll("sch", "s")
  if (/[bcdfghjklmnpqrstvwxz]{5,}/.test(letters))
    return "Address looks machine-made (unpronounceable)"
  if (local.split(".").filter((s) => s.length === 1).length >= 3)
    return "Address has odd dots (like g.m.a.i.l)"
  // Apple "Hide My Email" (word.word_x1@icloud.com) and similar relays:
  // forward to someone until switched off, then bounce.
  if (
    (domain === "icloud.com" &&
      (/^[a-z]+([._-][a-z]+){1,2}[._-](0[0-9a-z]|[0-9][a-z]|[a-z][0-9])$/.test(
        local,
      ) ||
        /^[0-9]{2}([._-][a-z]+){2}$/.test(local))) ||
    domain === "hidingmail.com"
  )
    return "Hidden relay address (may be switched off)"
  return null
}

type ContactToCheck = {
  email: string
  firstName: string
  lastName: string
  phone: string | null
}

/**
 * The address is clearly someone's "first.last" name, and it shares nothing
 * with the contact's name: "Thora Fadel" <geovanni.mayer@...>. Bots fill
 * forms from fake-name generators and pick name and address separately.
 */
function nameMismatch(email: string, first: string, last: string) {
  const plain = (s: string) =>
    s
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
  const local = plain(email.split("@")[0].split("+")[0])
  if (!/[._-]/.test(local)) return null
  const parts = local
    .split(/[._-]+/)
    .map((p) => p.replace(/[^a-z]/g, ""))
    .filter((p) => p.length >= 3)
  if (parts.length < 2) return null
  const names = plain(`${first} ${last}`)
    .split(/[^a-z]+/)
    .filter((n) => n.length >= 3)
  if (names.length === 0) return null
  // Same start counts too: nicknames and spellings (misha / mikhail is not,
  // but igor / igro, tuncay / tunjay, smirnaff / smirnov are).
  const related = parts.some((p) =>
    names.some(
      (n) => p.includes(n) || n.includes(p) || p.slice(0, 3) === n.slice(0, 3),
    ),
  )
  return related ? null : "Name doesn't match the address"
}

/** checkEmail, then the fake sign-up signs. */
export async function checkContact(
  c: ContactToCheck,
  badDomains: Set<string>,
): Promise<Verdict> {
  const v = await checkEmail(c.email, badDomains)
  if (v.invalid || v.risky) return v
  const sign =
    fakeName(c.firstName, c.lastName) ??
    generatedLooking(c.email) ??
    nameMismatch(c.email, c.firstName, c.lastName)
  return sign ? { risky: sign } : {}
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

/**
 * Numbered look-alikes: one base name with a counting number at one domain,
 * e.g. z3aka491@gmail.com ... z3aka497@gmail.com. 5+ of them with numbers
 * close together (a run, not john1 / john57 / john1990) look auto-generated:
 * bot sign-ups or made-up lists, which bounce or are spam traps. Marked risky
 * (not sent to until a person marks them OK).
 */
async function flagNumberedRuns() {
  return prisma.$executeRaw`
    WITH x AS (
      SELECT c.id, lower(split_part(c.email, '@', 2)) AS d, m[1] AS p, m[2]::int AS n
      FROM contact c,
        LATERAL (SELECT regexp_match(lower(split_part(c.email, '@', 1)), '^(.*[^0-9])([0-9]{1,9})$') AS m) r
      WHERE r.m IS NOT NULL AND c."emailOkAt" IS NULL
    ), runs AS (
      SELECT d, p, count(*) AS k
      FROM x
      GROUP BY d, p
      HAVING count(*) >= 5
        AND length(p) >= 3
        AND max(n) - min(n) + 1 <= count(*) * 2
    )
    UPDATE contact c
    SET "riskyReason" = 'Looks auto-generated: ' || runs.k || ' numbered addresses like ' || x.p || '…@' || x.d
    FROM x JOIN runs USING (d, p)
    WHERE c.id = x.id
      AND c."riskyReason" IS NULL
      AND c."invalidAt" IS NULL
      AND c."bouncedAt" IS NULL`
}

/**
 * One phone number given by 3+ contacts with different names (fake sign-ups
 * reuse numbers). Two names is usually a couple, a family or one person with
 * a nickname, so not flagged. Marked risky; can be marked OK.
 * A broken phone alone is not flagged: forms often put "+1" before a local
 * number, and the email is still fine.
 */
async function flagSharedPhones() {
  return prisma.$executeRaw`
    WITH x AS (
      SELECT id, regexp_replace(phone, '[^0-9]', '', 'g') AS digits,
        lower(trim("firstName") || ' ' || trim("lastName")) AS who
      FROM contact
      WHERE phone IS NOT NULL AND "emailOkAt" IS NULL
    ), shared AS (
      SELECT digits FROM x
      WHERE length(digits) >= 7
      GROUP BY digits
      HAVING count(DISTINCT who) >= 3
    )
    UPDATE contact c
    SET "riskyReason" = 'Phone number also used by someone with another name'
    FROM x JOIN shared USING (digits)
    WHERE c.id = x.id
      AND c."riskyReason" IS NULL
      AND c."invalidAt" IS NULL
      AND c."bouncedAt" IS NULL`
}

/** Background rounds: CHECK_BATCH contacts every CHECK_EVERY_MS (see send-scheduler.ts). */
export const CHECK_BATCH = 20_000
export const CHECK_EVERY_MS = 10_000

const g3 = globalThis as {
  __checkRunning?: boolean
  __checksPaused?: { paused: boolean; at: number }
}

// Pause / resume of the background checks (this one and the mailbox check),
// saved in app_setting so it survives a redeploy. Checks before a send
// still run.
const PAUSE_KEY = "addressChecksPaused"

/** Paused? Read from the DB at most every 5 seconds. */
export async function checksPaused() {
  const c = g3.__checksPaused
  if (c && Date.now() - c.at < 5000) return c.paused
  const row = await prisma.appSetting.findUnique({ where: { key: PAUSE_KEY } })
  const paused = row?.value === "1"
  g3.__checksPaused = { paused, at: Date.now() }
  return paused
}

export async function setChecksPaused(paused: boolean) {
  await prisma.appSetting.upsert({
    where: { key: PAUSE_KEY },
    create: { key: PAUSE_KEY, value: paused ? "1" : "0" },
    update: { value: paused ? "1" : "0" },
  })
  g3.__checksPaused = { paused, at: Date.now() }
}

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
    if (g3.__checkRunning || (await checksPaused()))
      return { checked: 0, invalid: 0 }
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
    select: {
      id: true,
      email: true,
      firstName: true,
      lastName: true,
      phone: true,
    },
    take: opts.limit,
  })

  const verdicts = await mapLimit(contacts, 20, (c) => checkContact(c, bad))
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

  // These need the whole table, so: background rounds only.
  if (!opts.ids && (fresh || contacts.length > 0)) {
    await flagNumberedRuns()
    await flagSharedPhones()
  }

  return {
    checked: contacts.length,
    invalid: verdicts.filter((v) => v.invalid).length,
  }
}

import { randomBytes } from "node:crypto"
import { lookup } from "node:dns/promises"
import { BlockList, connect } from "node:net"
import { prisma } from "@/lib/prisma"
import { checksPaused, mailHosts } from "@/lib/email-check"

// "Does this mailbox exist?" — asked of the address's own mail server, the
// way paid validators do it: connect on port 25, EHLO, MAIL FROM:<>,
// RCPT TO:<address>, then QUIT. No email is ever sent.
//
// Only for contacts that passed the free check (src/lib/email-check.ts).
// "550 5.1.1 no such user" -> invalidAt (Likely bounce). Trusted only when a
// made-up address at the same domain is refused too: a server that says yes
// to everything (catch-all) or no to everything (blocking us) proves nothing.
//
// Runs slowly in the background: a few addresses per connection, one
// connection at a time per mail server, and a 30 minute pause for a server
// that starts refusing us. Turn off with MAILBOX_CHECK=off.

type Result = "ok" | "missing" | "catch-all" | "unknown" | "skipped"
type Reply = { code: number; text: string }

export const MISSING_REASON = "Mailbox does not exist (its mail server said so)"

/** Addresses asked per connection (plus one made-up one per domain). */
const PER_SESSION = 20
/** Contacts picked per round; a round stops after ROUND_MS. */
const ROUND_PICK = 2000
const ROUND_MS = 50_000
export const MAILBOX_EVERY_MS = 60_000
const HOSTS_AT_ONCE = 8
const PAUSE_MS = 30 * 60_000

// These say "yes" to every address at RCPT time (and dislike being asked).
const ACCEPT_ALL = /^(yahoo|ymail|rocketmail|aol|aim)\.[a-z.]+$/

type State = {
  running: boolean
  port25?: { ok: boolean; at: number; error?: string }
  paused: Map<string, { until: number; why: string }> // by mail server
}
const g = globalThis as { __mailbox?: State }
g.__mailbox ??= { running: false, paused: new Map() }
const state = g.__mailbox

const enabled = () => process.env.MAILBOX_CHECK !== "off"
// Name we greet with. Servers check it against this IP's reverse DNS (PTR),
// so set MAILBOX_HELO to the PTR name (a DNS-only record, not proxied).
const heloName = () => {
  if (process.env.MAILBOX_HELO) return process.env.MAILBOX_HELO
  try {
    return new URL(process.env.BETTER_AUTH_URL ?? "").hostname || "localhost"
  } catch {
    return "localhost"
  }
}

// A sign-up can pick a domain whose mail server points inside our network
// (127.0.0.1, 10.x, cloud metadata at 169.254.169.254). Never connect there.
const PRIVATE = new BlockList()
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const)
  PRIVATE.addSubnet(net, bits, "ipv4")
for (const [net, bits] of [
  ["::", 127], // :: and ::1 (IPv4 written as IPv6, ::ffff:x, is checked
  // against the IPv4 rules by BlockList itself)
  ["64:ff9b::", 96], // NAT64
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const)
  PRIVATE.addSubnet(net, bits, "ipv6")
// Fake mail servers on 127.0.0.x in tests only.
const allowPrivate = () => process.env.MAILBOX_TEST_ALLOW_PRIVATE === "1"

/** First public address of a mail server, or null. */
async function publicAddress(host: string) {
  try {
    // IPv4 first: many servers (and Docker networks) have no IPv6 route
    const all = await lookup(host, { all: true, order: "ipv4first" })
    const ok = all.find(
      (a) =>
        allowPrivate() ||
        !PRIVATE.check(a.address, `ipv${a.family}` as "ipv4" | "ipv6"),
    )
    return ok?.address ?? null
  } catch {
    return null
  }
}

/** Longest a whole conversation may take, and most it may send us. */
const SESSION_MS = 30_000
const MAX_BYTES = 64 * 1024

type Asked =
  | { replies: Reply[] }
  | { error: string; code?: number; skip?: boolean }

/** One SMTP conversation. Returns one reply per address, or an error. */
export async function askServer(
  host: string,
  addresses: string[],
  port = Number(process.env.MAILBOX_SMTP_PORT ?? 25), // other port: tests only
): Promise<Asked> {
  const ip = await publicAddress(host)
  if (!ip) return { error: `no public address for ${host}`, skip: true }
  return converse(ip, addresses, port)
}

function converse(ip: string, addresses: string[], port: number) {
  return new Promise<Asked>((resolve) => {
    // connect to the checked IP itself (a second DNS answer could differ)
    const sock = connect({ host: ip, port })
    sock.setEncoding("utf8")
    sock.setTimeout(20_000)
    // hard limit: a server that drips bytes never hits the idle timeout
    const deadline = setTimeout(
      () => finish({ error: "took too long" }),
      SESSION_MS,
    )
    let received = 0
    let buf = ""
    let lines: string[] = []
    let waiting: ((r: Reply) => void) | null = null
    const queue: Reply[] = []
    let done = false
    const finish = (v: Asked) => {
      if (done) return
      done = true
      clearTimeout(deadline)
      sock.destroy()
      resolve(v)
      waiting?.({ code: 0, text: "closed" }) // unblock the conversation below
    }
    sock.on("data", (d: string) => {
      received += d.length
      if (received > MAX_BYTES) return finish({ error: "reply too long" })
      buf += d
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i).replace(/\r$/, "")
        buf = buf.slice(i + 1)
        lines.push(line)
        if (/^\d{3}(-)/.test(line)) continue // more lines follow
        const r = { code: Number(line.slice(0, 3)), text: lines.join(" ") }
        lines = []
        if (waiting) {
          const w = waiting
          waiting = null
          w(r)
        } else queue.push(r)
      }
    })
    sock.on("timeout", () => finish({ error: "timed out" }))
    sock.on("error", (e) => finish({ error: e.message }))
    sock.on("close", () => finish({ error: "connection closed" }))
    const next = () =>
      new Promise<Reply>((res) => {
        const r = queue.shift()
        if (r) res(r)
        else if (done) res({ code: 0, text: "closed" })
        else waiting = res
      })
    const say = (line: string) => {
      sock.write(`${line}\r\n`)
      return next()
    }

    void (async () => {
      const hello = await next()
      if (hello.code !== 220)
        return finish({ error: hello.text, code: hello.code })
      let r = await say(`EHLO ${heloName()}`)
      if (r.code !== 250) r = await say(`HELO ${heloName()}`)
      if (r.code !== 250) return finish({ error: r.text, code: r.code })
      r = await say("MAIL FROM:<>")
      if (r.code !== 250) return finish({ error: r.text, code: r.code })
      const replies: Reply[] = []
      for (const a of addresses) {
        if (done) return
        replies.push(await say(`RCPT TO:<${a}>`))
      }
      sock.write("QUIT\r\n")
      finish({ replies })
    })()
  })
}

/** What one RCPT reply says about the mailbox. */
export function readReply(r: Reply): "ok" | "missing" | "unknown" {
  if (r.code === 250 || r.code === 251) return "ok"
  if (r.code >= 500 && r.code < 600) {
    // refused because of us (block list, policy), not because of the address
    if (
      /5\.7\.\d|block|spam|policy|reputation|denied|banned|listed/i.test(r.text)
    )
      return "unknown"
    if (
      /5\.1\.[01]\b|5\.1\.10|does ?n[o']t exist|no such (user|mailbox|recipient)|user unknown|unknown (user|recipient)|mailbox (is )?unavailable|mailbox not found|recipient not found|invalid (recipient|mailbox)|no mailbox/i.test(
        r.text,
      )
    )
      return "missing"
  }
  return "unknown"
}

/** Can this server reach mail servers at all? Many hosts block port 25. */
async function port25Open() {
  const p = state.port25
  if (p && Date.now() - p.at < (p.ok ? 3600_000 : PAUSE_MS)) return p.ok
  const r = await askServer("gmail-smtp-in.l.google.com", [])
  const ok = "replies" in r
  state.port25 = { ok, at: Date.now(), error: ok ? undefined : r.error }
  if (!ok) console.warn("mailbox check: port 25 blocked:", r.error)
  return ok
}

export function mailboxCheckState() {
  return {
    enabled: enabled(),
    port25: state.port25
      ? { ok: state.port25.ok, error: state.port25.error }
      : null,
    ...pausedSummary(),
  }
}

/** Short reason for a refusal, to group them in the UI. */
function why(text: string) {
  if (/PTR|reverse DNS|rDNS|AUP#DNS/i.test(text))
    return "this server's IP has no reverse DNS (PTR) name"
  if (/listed|block ?list|blacklist|spamhaus|cloudmark|blocked/i.test(text))
    return "this server's IP is on a block list"
  if (/^4\d\d|try again|later|rate|too many/i.test(text))
    return "they asked us to slow down"
  if (/timed out|closed|ECONNRESET|UNREACH|ECONNREFUSED/i.test(text))
    return "no answer"
  return "refused for another reason"
}

function pause(host: string, text: string) {
  state.paused.set(host, { until: Date.now() + PAUSE_MS, why: why(text) })
  console.warn(`mailbox check: pausing ${host}: ${text.slice(0, 300)}`)
}

const isPaused = (host: string) =>
  (state.paused.get(host)?.until ?? 0) > Date.now()

function pausedSummary() {
  const now = Date.now()
  const live = [...state.paused.values()].filter((p) => p.until > now)
  const reasons = new Map<string, number>()
  for (const p of live) reasons.set(p.why, (reasons.get(p.why) ?? 0) + 1)
  return {
    pausedCount: live.length,
    nextRetryAt: live.length
      ? new Date(Math.min(...live.map((p) => p.until)))
      : null,
    pausedWhy: [...reasons].sort((a, b) => b[1] - a[1]),
  }
}

const SENDABLE_UNASKED = {
  emailCheckedAt: { not: null },
  mailboxCheckedAt: null,
  invalidAt: null,
  riskyReason: null,
  emailOkAt: null,
  unsubscribedAt: null,
  bouncedAt: null,
  complainedAt: null,
}

export function mailboxTodo() {
  return prisma.contact.count({ where: SENDABLE_UNASKED })
}

async function save(ids: string[], result: Result) {
  if (ids.length === 0) return
  const now = new Date()
  await prisma.contact.updateMany({
    where: { id: { in: ids } },
    data: {
      mailboxCheckedAt: now,
      mailboxResult: result,
      ...(result === "missing"
        ? { invalidAt: now, invalidReason: MISSING_REASON }
        : {}),
    },
  })
}

type C = { id: string; email: string }

/** Asks one mail server about its share of contacts, a session at a time. */
async function askHost(host: string, contacts: C[], until: number) {
  for (let i = 0; i < contacts.length && Date.now() < until; i += PER_SESSION) {
    if (await checksPaused()) return // stops within a few seconds
    if (isPaused(host)) return
    const batch = contacts.slice(i, i + PER_SESSION)
    const domains = [...new Set(batch.map((c) => c.email.split("@")[1]))]
    // a made-up address per domain: tells catch-all and honest servers apart
    const fakes = domains.map((d) => `zz${randomBytes(6).toString("hex")}@${d}`)
    const r = await askServer(host, [...fakes, ...batch.map((c) => c.email)])
    if ("error" in r && r.skip) {
      // mail server points somewhere we never connect to
      await save(
        contacts.map((c) => c.id),
        "skipped",
      )
      return
    }
    if ("error" in r) {
      // refused or throttled: leave these for later, give the server a rest
      pause(host, r.error)
      return
    }
    const fakeSays = new Map(
      domains.map((d, k) => [d, readReply(r.replies[k])]),
    )
    const out: Record<Result, string[]> = {
      ok: [],
      missing: [],
      "catch-all": [],
      unknown: [],
      skipped: [],
    }
    // everything refused for reasons other than the address: we are blocked
    if (r.replies.every((x) => x.code >= 500 && readReply(x) === "unknown")) {
      pause(host, r.replies[0]?.text ?? "refused")
      return
    }
    let later: string | null = null
    batch.forEach((c, k) => {
      const reply = r.replies[fakes.length + k]
      if (reply.code >= 400 && reply.code < 500) {
        later ??= reply.text // greylisted / slow down: ask again later
        return
      }
      const says = readReply(reply)
      const fake = fakeSays.get(c.email.split("@")[1])
      if (fake === "ok") out["catch-all"].push(c.id)
      else if (says === "missing" && fake === "missing") out.missing.push(c.id)
      else if (says === "ok") out.ok.push(c.id)
      else out.unknown.push(c.id)
    })
    for (const [result, ids] of Object.entries(out))
      await save(ids, result as Result)
    if (later) return pause(host, later)
    await new Promise((res) => setTimeout(res, 1000))
  }
}

/** One background round (see send-scheduler.ts). */
export async function checkMailboxes() {
  if (!enabled() || state.running || (await checksPaused())) return
  state.running = true
  try {
    if (!(await port25Open())) return
    const until = Date.now() + ROUND_MS
    // ponytail: picks by id, so while a big server (Gmail) is paused the
    // same rows come back each round; pick per domain if that gets slow.
    const contacts = await prisma.contact.findMany({
      where: SENDABLE_UNASKED,
      select: { id: true, email: true },
      orderBy: { id: "asc" },
      take: ROUND_PICK,
    })
    const byHost = new Map<string, C[]>()
    const skipped: string[] = []
    for (const c of contacts) {
      const domain = c.email.toLowerCase().split("@")[1]
      // never put odd characters into an SMTP command
      if (!domain || /[\s<>]/.test(c.email) || ACCEPT_ALL.test(domain)) {
        skipped.push(c.id)
        continue
      }
      const host = (await mailHosts(domain))[0]
      if (!host) continue // lookup failed; next round
      if (isPaused(host)) continue
      const list = byHost.get(host) ?? []
      list.push({ id: c.id, email: c.email.toLowerCase() })
      byHost.set(host, list)
    }
    await save(skipped, "skipped")
    const hosts = [...byHost]
    let k = 0
    await Promise.all(
      Array.from({ length: HOSTS_AT_ONCE }, async () => {
        while (k < hosts.length && Date.now() < until) {
          const [host, list] = hosts[k++]
          await askHost(host, list, until)
        }
      }),
    )
  } finally {
    state.running = false
  }
}

import { NextResponse } from "next/server"
import { auth } from "@/lib/auth"
import { buildContactWhere } from "@/lib/contact-filter"
import { prisma } from "@/lib/prisma"

export const runtime = "nodejs"

const PAGE = 5000
const cell = (v: string) =>
  /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v

// CSV of every contact matching the contacts page filters. Streams page by
// page (id cursor), so the browser download starts at once, even for 400k+.
export async function GET(request: Request) {
  const session = await auth.api.getSession({ headers: request.headers })
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  const q = new URL(request.url).searchParams
  const where = buildContactWhere(
    q.get("search") ?? "",
    q.get("campaignFilter") ?? "all",
    q.get("listId"),
    q.get("status") ?? "all",
  )

  const enc = new TextEncoder()
  let cursor: string | undefined
  let started = false
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!started) {
        started = true
        controller.enqueue(
          enc.encode("﻿First Name,Last Name,Email,Phone,Date\n"),
        )
      }
      const rows = await prisma.contact.findMany({
        where,
        orderBy: { id: "asc" },
        take: PAGE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          phone: true,
          createdAt: true,
        },
      })
      if (rows.length === 0) return controller.close()
      cursor = rows[rows.length - 1].id
      let out = ""
      for (const c of rows)
        out += `${[
          c.firstName,
          c.lastName,
          c.email,
          c.phone ?? "",
          c.createdAt.toLocaleDateString("en-US"),
        ]
          .map(cell)
          .join(",")}\n`
      controller.enqueue(enc.encode(out))
      if (rows.length < PAGE) controller.close()
    },
  })

  return new Response(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="contacts.csv"',
      "Cache-Control": "no-store",
    },
  })
}

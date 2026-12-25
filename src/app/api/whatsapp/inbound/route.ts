import { NextResponse } from "next/server";

import { adminConfigured } from "@/lib/supabase/admin";
import { inboundKeyMatches, parseInbound, saveWhatsAppMessage } from "@/lib/whatsapp-inbox";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Gupshup -> admin Leads inbox.
 * Gupshup app LeafGenix -> Webhooks -> Callback URL:
 *   https://leafgenix.in/api/whatsapp/inbound?key=<whatsappInboundKey()>
 */

function authorised(request: Request): boolean {
  return inboundKeyMatches(new URL(request.url).searchParams.get("key"));
}

/** Gupshup checks that the URL answers before saving it. */
export function GET(request: Request) {
  return authorised(request) ? new Response("ok", { status: 200 }) : new Response("Forbidden", { status: 403 });
}

export async function POST(request: Request) {
  if (!authorised(request)) return new Response("Forbidden", { status: 403 });
  if (!adminConfigured()) return NextResponse.json({ error: "Not configured" }, { status: 503 });

  let body: unknown = null;
  try {
    body = await request.json();
  } catch {
    // Gupshup's URL check and some events carry no JSON; answer 200 so it is accepted.
    return NextResponse.json({ ok: true, received: 0 });
  }

  const messages = parseInbound(body);
  let failed = 0;
  for (const message of messages) {
    try {
      await saveWhatsAppMessage(message);
    } catch (err) {
      failed += 1;
      console.error("[whatsapp-inbox] save failed", message.id, err instanceof Error ? err.message : String(err));
    }
  }
  // A non-2xx makes Gupshup retry; saved messages are skipped on retry.
  if (failed) return NextResponse.json({ error: "Some messages were not saved" }, { status: 500 });
  return NextResponse.json({ ok: true, received: messages.length });
}

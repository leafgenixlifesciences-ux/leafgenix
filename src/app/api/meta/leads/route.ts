import { NextResponse } from "next/server";
import { z } from "zod";

import {
  fetchMetaLead,
  ingestSecretMatches,
  saveMetaLead,
  verifyMetaSignature,
  type MetaLead,
} from "@/lib/meta-leads";
import { adminConfigured } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Meta Lead Ads -> admin Leads inbox + admin email.
 *
 * Meta webhook (App Dashboard -> Webhooks -> Page -> field `leadgen`):
 *   Callback URL  https://leafgenix.in/api/meta/leads
 *   Verify token  META_WEBHOOK_VERIFY_TOKEN
 *   Signed with   META_APP_SECRET; lead details fetched with META_PAGE_ACCESS_TOKEN
 *
 * Direct import (back-fill, Zapier, etc.):
 *   POST /api/meta/leads  Authorization: Bearer <LEAD_INGEST_SECRET>
 *   { "leads": [ <Graph API lead objects> ] }
 */

/** Meta's one-time subscription handshake. */
export function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const token = process.env.META_WEBHOOK_VERIFY_TOKEN;
  if (
    token &&
    params.get("hub.mode") === "subscribe" &&
    params.get("hub.verify_token") === token
  ) {
    return new Response(params.get("hub.challenge") ?? "", { status: 200 });
  }
  return new Response("Forbidden", { status: 403 });
}

const leadSchema = z.object({
  id: z.string().min(1).max(64),
  created_time: z.string().optional(),
  field_data: z
    .array(z.object({ name: z.string().max(120), values: z.array(z.string().max(500)).optional() }))
    .max(40)
    .optional(),
  ad_name: z.string().max(300).optional(),
  adset_name: z.string().max(300).optional(),
  campaign_name: z.string().max(300).optional(),
  form_name: z.string().max(300).optional(),
  form_id: z.string().max(64).optional(),
  platform: z.string().max(20).optional(),
});

export async function POST(request: Request) {
  if (!adminConfigured()) {
    console.error("[meta-leads] SUPABASE_SERVICE_ROLE_KEY is not set");
    return NextResponse.json({ error: "Not configured" }, { status: 503 });
  }

  const rawBody = await request.text();
  const authorization = request.headers.get("authorization");

  // ---- direct import -----------------------------------------------------
  if (authorization) {
    if (!ingestSecretMatches(authorization)) {
      return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
    }
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Malformed request" }, { status: 400 });
    }
    const parsed = z.object({ leads: z.array(leadSchema).min(1).max(200) }).safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid leads payload" }, { status: 422 });
    }
    const results = { saved: 0, duplicate: 0, failed: 0 };
    for (const lead of parsed.data.leads) {
      try {
        results[await saveMetaLead(lead as MetaLead, { notify: false })] += 1;
      } catch (err) {
        results.failed += 1;
        console.error("[meta-leads] import failed", lead.id, err instanceof Error ? err.message : String(err));
      }
    }
    return NextResponse.json({ ok: true, ...results });
  }

  // ---- Meta webhook ------------------------------------------------------
  if (!verifyMetaSignature(rawBody, request.headers.get("x-hub-signature-256"))) {
    console.warn("[meta-leads] rejected: bad or missing signature");
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  let event: {
    object?: string;
    entry?: { changes?: { field?: string; value?: { leadgen_id?: string } }[] }[];
  };
  try {
    event = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Malformed payload" }, { status: 400 });
  }

  const leadIds = (event.entry ?? [])
    .flatMap((entry) => entry.changes ?? [])
    .filter((change) => change.field === "leadgen" && change.value?.leadgen_id)
    .map((change) => change.value!.leadgen_id!);

  let failed = false;
  for (const leadId of leadIds) {
    try {
      await saveMetaLead(await fetchMetaLead(leadId));
    } catch (err) {
      failed = true;
      console.error("[meta-leads] webhook lead failed", leadId, err instanceof Error ? err.message : String(err));
    }
  }
  // A non-2xx makes Meta retry later; stored leads are skipped on retry.
  return failed
    ? NextResponse.json({ error: "Retry later" }, { status: 500 })
    : NextResponse.json({ ok: true, received: leadIds.length });
}

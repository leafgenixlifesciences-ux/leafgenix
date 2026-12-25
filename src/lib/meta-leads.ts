import { createHmac, timingSafeEqual } from "node:crypto";

import { sendMetaLeadEmail } from "@/lib/email";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Meta (Facebook / Instagram) Lead Ads -> admin Leads inbox.
 *
 * Leads arrive two ways, both handled by /api/meta/leads:
 *   1. Meta's own `leadgen` webhook. Meta only sends the lead id, so the full
 *      lead is fetched from the Graph API with META_PAGE_ACCESS_TOKEN.
 *   2. A Bearer-authenticated JSON post (LEAD_INGEST_SECRET) carrying lead
 *      objects in the Graph API shape. Used for back-filling old leads and by
 *      relay tools such as Zapier.
 *
 * Every lead lands in `contact_messages` (the admin Leads tab) and the admin
 * gets one email per lead. A lead id is never stored twice.
 */

const GRAPH = "https://graph.facebook.com/v21.0";

export type MetaLead = {
  id: string;
  created_time?: string;
  field_data?: { name: string; values?: string[] }[];
  ad_name?: string;
  adset_name?: string;
  campaign_name?: string;
  form_name?: string;
  form_id?: string;
  platform?: string;
};

export type SavedLead = {
  id: string;
  name: string;
  phone: string | null;
  city: string | null;
  answers: { label: string; value: string }[];
  campaign: string | null;
  platform: string | null;
  metaLeadId: string;
  createdAt: string;
};

export function metaMarker(leadId: string): string {
  return `Meta lead ID: ${leadId}`;
}

/** Meta signs the raw body with the app secret: "sha256=<hex>". */
export function verifyMetaSignature(rawBody: string, header: string | null): boolean {
  const secret = process.env.META_APP_SECRET;
  if (!secret || !header?.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const given = header.slice(7);
  if (given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given, "hex"), Buffer.from(expected, "hex"));
}

export function ingestSecretMatches(header: string | null): boolean {
  const secret = process.env.LEAD_INGEST_SECRET;
  if (!secret || !header?.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice(7));
  const expected = Buffer.from(secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function fetchMetaLead(leadId: string): Promise<MetaLead> {
  const token = process.env.META_PAGE_ACCESS_TOKEN;
  if (!token) throw new Error("META_PAGE_ACCESS_TOKEN is not set");
  const url = new URL(`${GRAPH}/${encodeURIComponent(leadId)}`);
  url.searchParams.set(
    "fields",
    "id,created_time,field_data,ad_name,adset_name,campaign_name,form_id,platform",
  );
  url.searchParams.set("access_token", token);
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Graph API returned ${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as MetaLead;
}

function pretty(key: string): string {
  const text = key.replace(/[_?]+/g, " ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function field(lead: MetaLead, ...names: string[]): string | null {
  for (const entry of lead.field_data ?? []) {
    if (names.includes(entry.name.toLowerCase()) && entry.values?.[0]) {
      return entry.values[0].trim();
    }
  }
  return null;
}

const CONTACT_FIELDS = new Set([
  "full_name", "first_name", "last_name", "phone_number", "whatsapp_number", "city", "email",
]);

/**
 * Stores one lead (skipping it if already stored) and emails the admin.
 * Pass `notify: false` for back-fills, so old leads do not each send an alert.
 */
export async function saveMetaLead(
  lead: MetaLead,
  { notify = true }: { notify?: boolean } = {},
): Promise<"saved" | "duplicate"> {
  if (!lead.id) throw new Error("Lead has no id");
  const admin = createAdminClient();
  const marker = metaMarker(lead.id);

  const existing = await admin
    .from("contact_messages")
    .select("id")
    .ilike("message", `%${marker}%`)
    .limit(1);
  if (existing.error) throw new Error(existing.error.message);
  if (existing.data?.length) return "duplicate";

  const name =
    field(lead, "full_name") ||
    [field(lead, "first_name"), field(lead, "last_name")].filter(Boolean).join(" ") ||
    "Meta lead";
  const phone = field(lead, "whatsapp_number", "phone_number");
  const city = field(lead, "city");
  const email = field(lead, "email") ?? "";
  const answers = (lead.field_data ?? [])
    .filter((entry) => !CONTACT_FIELDS.has(entry.name.toLowerCase()) && entry.values?.[0])
    .map((entry) => ({ label: pretty(entry.name), value: pretty(entry.values![0]) }));
  const platform =
    lead.platform === "ig" ? "Instagram" : lead.platform === "fb" ? "Facebook" : lead.platform || null;
  const createdAt = lead.created_time ? new Date(lead.created_time).toISOString() : new Date().toISOString();

  const message = [
    city ? `City: ${city}` : null,
    ...answers.map((a) => `${a.label}: ${a.value}`),
    lead.campaign_name ? `Campaign: ${lead.campaign_name}` : null,
    lead.ad_name ? `Ad: ${lead.ad_name}` : null,
    platform ? `Platform: ${platform}` : null,
    marker,
  ]
    .filter(Boolean)
    .join("\n");

  const { data, error } = await admin
    .from("contact_messages")
    .insert({
      name,
      email,
      phone,
      subject: `Meta lead · ${lead.form_name || "Instant form"}`,
      message,
      created_at: createdAt,
    })
    .select("id")
    .single();
  if (error || !data) throw new Error(error?.message ?? "Lead was not saved");
  if (!notify) return "saved";

  try {
    await sendMetaLeadEmail({
      id: data.id,
      name,
      phone,
      city,
      answers,
      campaign: lead.campaign_name ?? null,
      platform,
      metaLeadId: lead.id,
      createdAt,
    });
  } catch (err) {
    // The lead is safely stored; a mail outage must not make Meta resend it.
    console.error("[meta-leads] email failed", err instanceof Error ? err.message : String(err));
  }
  return "saved";
}

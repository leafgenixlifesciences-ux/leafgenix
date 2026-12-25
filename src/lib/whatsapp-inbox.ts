import { createHash, timingSafeEqual } from "node:crypto";

import { sendWhatsAppChatEmail } from "@/lib/email";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Incoming WhatsApp messages (Gupshup, number 919501901100) -> admin Leads inbox.
 *
 * Gupshup posts every event for the LeafGenix app to /api/whatsapp/inbound?key=<key>.
 * Customer messages are kept as one "WhatsApp chat" lead per number per 24 hours:
 * the first message creates the lead and emails the admin, later messages are
 * appended to the same lead and reopen it. Delivery receipts are ignored.
 */

export const WHATSAPP_SUBJECT = "WhatsApp chat";
const THREAD_WINDOW_MS = 24 * 60 * 60 * 1000;
const IDS_PREFIX = "WhatsApp msg IDs:";

export type InboundWhatsApp = {
  id: string;
  from: string;
  name: string | null;
  sentAt: string;
  text: string;
  adHeadline: string | null;
};

/** The ?key= value Gupshup must send. Derived from LEAD_INGEST_SECRET, so no extra secret is needed. */
export function whatsappInboundKey(): string | null {
  const secret = process.env.LEAD_INGEST_SECRET;
  if (!secret) return null;
  return createHash("sha256").update(`${secret}:whatsapp-inbound`).digest("hex").slice(0, 32);
}

export function inboundKeyMatches(given: string | null): boolean {
  const expected = whatsappInboundKey();
  if (!expected || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

function describe(type: string | null, m: Json): string {
  const body =
    str(obj(m.text).body) ??
    str(obj(m.button).text) ??
    str(obj(obj(m.interactive).button_reply).title) ??
    str(obj(obj(m.interactive).list_reply).title);
  if (body) return body;
  for (const media of ["image", "video", "document", "audio", "sticker"]) {
    if (type === media || m[media]) {
      const caption = str(obj(m[media]).caption);
      return caption ? `[${media}] ${caption}` : `[${media}]`;
    }
  }
  if (type === "location" || m.location) return "[location]";
  if (type === "contacts" || m.contacts) return "[contact card]";
  return type ? `[${type}]` : "[message]";
}

/** Reads Meta-format (v3) or Gupshup-format (v2) payloads. Returns only customer messages. */
export function parseInbound(body: unknown): InboundWhatsApp[] {
  const root = obj(body);
  const out: InboundWhatsApp[] = [];

  if (root.object === "whatsapp_business_account" || Array.isArray(root.entry)) {
    for (const entry of (root.entry as unknown[]) ?? []) {
      for (const change of (obj(entry).changes as unknown[]) ?? []) {
        const value = obj(obj(change).value);
        const contacts = (value.contacts as unknown[]) ?? [];
        for (const raw of (value.messages as unknown[]) ?? []) {
          const m = obj(raw);
          const from = str(m.from);
          const id = str(m.id);
          if (!from || !id) continue;
          const contact = obj(contacts.find((c) => obj(c).wa_id === from) ?? contacts[0]);
          const ts = Number(m.timestamp);
          out.push({
            id,
            from: from.replace(/\D/g, ""),
            name: str(obj(contact.profile).name),
            sentAt: new Date(Number.isFinite(ts) && ts > 0 ? ts * 1000 : Date.now()).toISOString(),
            text: describe(str(m.type), m),
            adHeadline: str(obj(m.referral).headline) ?? str(obj(m.referral).body),
          });
        }
      }
    }
    return out;
  }

  if (root.type === "message") {
    const p = obj(root.payload);
    const sender = obj(p.sender);
    const inner = obj(p.payload);
    const from = str(sender.phone) ?? str(p.source);
    const id = str(p.id);
    if (from && id) {
      const ts = Number(root.timestamp);
      const type = str(p.type);
      const text =
        str(inner.text) ??
        str(inner.title) ??
        (str(inner.caption) ? `[${type}] ${inner.caption}` : type ? `[${type}]` : "[message]");
      out.push({
        id,
        from: from.replace(/\D/g, ""),
        name: str(sender.name),
        sentAt: new Date(Number.isFinite(ts) && ts > 0 ? ts : Date.now()).toISOString(),
        text,
        adHeadline: str(obj(p.referral).headline),
      });
    }
  }
  return out;
}

const shortId = (id: string) => id.replace(/[^A-Za-z0-9]/g, "").slice(-16);

function stamp(iso: string): string {
  return new Date(iso).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

function compose(lines: string[], ids: string[]): string {
  return [...lines, "", `${IDS_PREFIX} ${ids.join(" ")}`].join("\n");
}

function split(message: string): { lines: string[]; ids: string[] } {
  const all = message.split("\n");
  const idsLine = all.findIndex((l) => l.startsWith(IDS_PREFIX));
  if (idsLine === -1) return { lines: all, ids: [] };
  const lines = all.slice(0, idsLine);
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return { lines, ids: all[idsLine].slice(IDS_PREFIX.length).trim().split(/\s+/).filter(Boolean) };
}

/** Adds one customer message to the inbox. */
export async function saveWhatsAppMessage(msg: InboundWhatsApp): Promise<"new-chat" | "appended" | "duplicate"> {
  const admin = createAdminClient();
  const ref = shortId(msg.id);
  const phone = `+${msg.from}`;

  const seen = await admin.from("contact_messages").select("id").ilike("message", `%${ref}%`).limit(1);
  if (seen.error) throw new Error(seen.error.message);
  if (seen.data?.length) return "duplicate";

  const line = `[${stamp(msg.sentAt)}] ${msg.text}`;
  const since = new Date(Date.now() - THREAD_WINDOW_MS).toISOString();
  const open = await admin
    .from("contact_messages")
    .select("id, message, name")
    .eq("subject", WHATSAPP_SUBJECT)
    .eq("phone", phone)
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(1);
  if (open.error) throw new Error(open.error.message);

  const thread = open.data?.[0];
  if (thread) {
    const { lines, ids } = split(thread.message ?? "");
    const update: Record<string, unknown> = { message: compose([...lines, line], [...ids, ref]), handled: false };
    if (msg.name && thread.name === "WhatsApp contact") update.name = msg.name;
    const { error } = await admin.from("contact_messages").update(update).eq("id", thread.id);
    if (error) throw new Error(error.message);
    return "appended";
  }

  const name = msg.name ?? "WhatsApp contact";
  const lines = [...(msg.adHeadline ? [`From ad: ${msg.adHeadline}`] : []), line];
  const { data, error } = await admin
    .from("contact_messages")
    .insert({ name, email: "", phone, subject: WHATSAPP_SUBJECT, message: compose(lines, [ref]), created_at: msg.sentAt })
    .select("id")
    .single();
  if (error || !data) throw new Error(error?.message ?? "WhatsApp chat was not saved");

  try {
    await sendWhatsAppChatEmail({ name, phone, text: msg.text, adHeadline: msg.adHeadline, sentAt: msg.sentAt, messageId: ref });
  } catch (err) {
    console.error("[whatsapp-inbox] email failed", err instanceof Error ? err.message : String(err));
  }
  return "new-chat";
}

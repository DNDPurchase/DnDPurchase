import { addDoc, arrayUnion, collection, doc, setDoc } from "firebase/firestore"
import { db } from "./firebase"
import { logger } from "./logger"

// Persistent record of every WhatsApp send attempt and Meta's delivery callbacks.
// Vercel (Hobby) keeps runtime logs for ~1 hour only, so failures used to vanish.
// Inspect in Firestore -> collection "whatsapp_log". Only the LAST 4 digits of a
// phone number are stored (privacy). Logging must NEVER break or block a send:
// every write is time-boxed and its errors are swallowed.

const COLLECTION = "whatsapp_log"
const WRITE_TIMEOUT_MS = 2500

export type WhatsAppSendStatus =
    | "accepted"            // Meta's API accepted it (delivery status follows via webhook)
    | "rejected"            // Meta's API returned an error
    | "failed"              // network/other error before Meta answered
    | "refused_bad_number"  // our own phone-format check refused to send
    | "test_mode"           // WHATSAPP_TEST_MODE=true, nothing sent
    | "simulated"           // credentials missing, nothing sent

const last4 = (phone?: string) => String(phone || "").replace(/\D/g, "").slice(-4)
const docId = (messageId: string) => messageId.replace(/[\/\s]/g, "_")
const runtimeEnv = () => process.env.VERCEL_ENV || "local"

function clean<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
    return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null))
}

async function safely(label: string, op: () => Promise<unknown>) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        await Promise.race([
            op(),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("timeout")), WRITE_TIMEOUT_MS)
            }),
        ])
    } catch (error) {
        logger.warn("WhatsApp log write failed (message sending is unaffected)", { label, error: (error as Error)?.message })
    } finally {
        if (timer) clearTimeout(timer)
    }
}

export async function logWhatsAppSend(entry: {
    template: string
    to: string
    status: WhatsAppSendStatus
    messageId?: string
    errorCode?: number | string
    errorMessage?: string
    ref?: string // e.g. inquiry / offer id this message is about
}) {
    const now = new Date().toISOString()
    const data = clean({
        template: entry.template,
        to_last4: last4(entry.to),
        status: entry.status,
        message_id: entry.messageId,
        error_code: entry.errorCode,
        error_message: entry.errorMessage ? String(entry.errorMessage).slice(0, 500) : undefined,
        ref: entry.ref,
        env: runtimeEnv(),
        created_at: now,
        updated_at: now,
    })
    await safely("send", async () => {
        if (entry.messageId) {
            await setDoc(doc(db, COLLECTION, docId(entry.messageId)), data, { merge: true })
        } else {
            await addDoc(collection(db, COLLECTION), data)
        }
    })
}

// Meta's delivery receipt for a message we sent (sent / delivered / read / failed)
export async function logWhatsAppStatus(entry: {
    messageId: string
    status: string
    timestampSec?: number | string
    recipientId?: string
    errorCode?: number | string
    errorTitle?: string
    errorDetail?: string
}) {
    if (!entry.messageId) return
    const at = entry.timestampSec && !Number.isNaN(Number(entry.timestampSec))
        ? new Date(Number(entry.timestampSec) * 1000).toISOString()
        : new Date().toISOString()
    const event = clean({
        status: entry.status,
        at,
        error_code: entry.errorCode,
        error_title: entry.errorTitle,
    })
    const data = clean({
        message_id: entry.messageId,
        to_last4: last4(entry.recipientId),
        delivery_status: entry.status,
        delivery_at: at,
        delivery_error_code: entry.errorCode,
        delivery_error_title: entry.errorTitle,
        delivery_error_detail: entry.errorDetail ? String(entry.errorDetail).slice(0, 500) : undefined,
        updated_at: new Date().toISOString(),
        delivery_events: arrayUnion(event),
    })
    await safely("status", () => setDoc(doc(db, COLLECTION, docId(entry.messageId)), data, { merge: true }))
}

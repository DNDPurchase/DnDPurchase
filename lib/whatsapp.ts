import { logger } from "./logger"
import { logWhatsAppSend } from "./whatsapp-log"

// Read lazily so scripts that load dotenv before importing this module work correctly
function getConfig() {
    const token = process.env.WHATSAPP_ACCESS_TOKEN || ""
    const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID || ""
    return {
        testMode: process.env.WHATSAPP_TEST_MODE === "true",
        token,
        phoneId,
        apiUrl: `https://graph.facebook.com/v20.0/${phoneId}/messages`,
    }
}

interface TemplateComponent {
    type: "body" | "button"
    parameters: Array<{ type: "text"; text: string }>
    sub_type?: "url"
    index?: string
}

interface WhatsAppPayload {
    to: string
    templateName: string
    variables?: string[]       // ordered body {{1}}, {{2}}, ... values
    urlButtonParams?: string[] // ordered URL button {{1}}, ... values (button index 0)
    ref?: string               // inquiry/offer id this message is about (for the send log only)
}

function normalizePhone(raw: string): string {
    let clean = String(raw || "").replace(/\D/g, "")
    if (clean.length === 10) clean = "91" + clean
    else if (clean.length === 11 && clean.startsWith("0")) clean = "91" + clean.slice(1)
    return clean
}

async function sendOneWhatsApp(payload: WhatsAppPayload): Promise<{ success: boolean; messageId?: string }> {
    const { testMode, token, phoneId, apiUrl } = getConfig()
    // What this message is about: explicit ref, else the first body variable (usually the inquiry/offer id)
    const ref = payload.ref ?? payload.variables?.[0]
    const base = { template: payload.templateName, to: payload.to, ref }

    if (testMode) {
        logger.info("WhatsApp test mode enabled; skipping actual send", { payload })
        await logWhatsAppSend({ ...base, status: "test_mode" })
        return { success: true, messageId: "test-mode-wa-" + Date.now() }
    }

    if (!token || !phoneId) {
        logger.warn("WhatsApp credentials not configured. Simulating send.", { payload })
        await logWhatsAppSend({ ...base, status: "simulated" })
        return { success: true, messageId: "simulated-wa-" + Date.now() }
    }

    const cleanPhone = normalizePhone(payload.to)
    if (!/^91\d{10}$/.test(cleanPhone)) {
        logger.error("Refusing to send WhatsApp to malformed number", { raw: payload.to })
        await logWhatsAppSend({ ...base, status: "refused_bad_number", errorMessage: "phone failed ^91\\d{10}$ check" })
        throw new Error(`Invalid phone number format: "${payload.to}"`)
    }

    const components: TemplateComponent[] = []

    if (payload.variables && payload.variables.length > 0) {
        components.push({
            type: "body",
            parameters: payload.variables.map(v => ({ type: "text" as const, text: String(v) })),
        })
    }

    if (payload.urlButtonParams && payload.urlButtonParams.length > 0) {
        components.push({
            type: "button",
            sub_type: "url",
            index: "0",
            parameters: payload.urlButtonParams.map(v => ({ type: "text" as const, text: String(v) })),
        })
    }

    const body: any = {
        messaging_product: "whatsapp",
        to: cleanPhone,
        type: "template",
        template: {
            name: payload.templateName,
            language: { code: "en" },
        }
    }

    if (components.length > 0) {
        body.template.components = components
    }

    let apiErrorLogged = false
    try {
        const response = await fetch(apiUrl, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${token}`,
            },
            body: JSON.stringify(body),
        })

        const data = await response.json()

        if (!response.ok) {
            const errorCode = data?.error?.code
            const errorMsg = data?.error?.message || JSON.stringify(data)
            logger.error("WhatsApp API error", { status: response.status, code: errorCode, message: errorMsg, to: cleanPhone, template: payload.templateName })
            apiErrorLogged = true
            await logWhatsAppSend({ ...base, status: "rejected", errorCode: errorCode ?? response.status, errorMessage: errorMsg })
            throw new Error(`WhatsApp API error ${errorCode}: ${errorMsg}`)
        }

        const messageId = data?.messages?.[0]?.id
        logger.info("WhatsApp message sent", { to: cleanPhone, template: payload.templateName, messageId })
        await logWhatsAppSend({ ...base, status: "accepted", messageId })
        return { success: true, messageId }
    } catch (error) {
        logger.error("Failed to send WhatsApp message", { error: (error as Error).message, to: cleanPhone, template: payload.templateName })
        if (!apiErrorLogged) {
            await logWhatsAppSend({ ...base, status: "failed", errorMessage: (error as Error).message })
        }
        throw error
    }
}

// Optional tracker copy: when WHATSAPP_MIRROR_TO is set (set it in Vercel *Production* only),
// every real WhatsApp message is ALSO sent to that number so its owner can follow all traffic.
// It reuses the same approved template + variables (WhatsApp does not allow free text outside the
// 24h window), so the copy shows the message content but not the original recipient — the
// recipient/status for each message is in the Firestore "whatsapp_log" collection.
// A failed copy never affects the real message. Unset the variable to switch copies off.
async function sendTrackerCopy(payload: WhatsAppPayload) {
    const mirrorRaw = process.env.WHATSAPP_MIRROR_TO
    if (!mirrorRaw) return
    const { testMode, token, phoneId } = getConfig()
    if (testMode || !token || !phoneId) return // nothing real was sent, so nothing to copy
    const mirrorPhone = normalizePhone(mirrorRaw)
    if (!/^91\d{10}$/.test(mirrorPhone)) {
        logger.warn("WHATSAPP_MIRROR_TO is not a valid Indian mobile number; skipping tracker copy")
        return
    }
    if (mirrorPhone === normalizePhone(payload.to)) return // tracker is already the recipient
    try {
        await sendOneWhatsApp({
            ...payload,
            to: mirrorRaw,
            ref: `tracker-copy:${payload.ref ?? payload.variables?.[0] ?? ""}`,
        })
    } catch (error) {
        logger.warn("WhatsApp tracker copy failed (original message unaffected)", { error: (error as Error)?.message, template: payload.templateName })
    }
}

async function sendWhatsAppTemplate(payload: WhatsAppPayload): Promise<{ success: boolean; messageId?: string }> {
    const result = await sendOneWhatsApp(payload) // throws exactly as before if the real send fails
    await sendTrackerCopy(payload)                // never throws
    return result
}

// ---------------------------------------------------------------------------
// Application-level notification functions
// Drop-in replacements for lib/sms.ts — same signatures
// ---------------------------------------------------------------------------

export async function sendWelcomeSMS(to: string, _name: string) {
    return sendWhatsAppTemplate({
        to,
        templateName: process.env.WHATSAPP_TEMPLATE_WELCOME || "dnd_welcome_v2",
    })
}

export async function notifySellerOfNewInquirySMS(to: string, inquiryId?: string) {
    return sendWhatsAppTemplate({
        to,
        templateName: process.env.WHATSAPP_TEMPLATE_NEW_INQUIRY || "dnd_new_inquiry_v4",
        ref: inquiryId, // template has no body variable; ref is for the send log only
    })
}

export async function notifyBuyerToStartBiddingSMS(to: string, inquiryId: string) {
    return sendWhatsAppTemplate({
        to,
        templateName: process.env.WHATSAPP_TEMPLATE_START_BIDDING || "dnd_start_bidding",
        variables: [inquiryId],
        urlButtonParams: [inquiryId],
    })
}

export async function notifySellersOfBiddingSMS(to: string, inquiryId: string) {
    return sendWhatsAppTemplate({
        to,
        templateName: process.env.WHATSAPP_TEMPLATE_BIDDING_STARTED || "dnd_bidding_started_v2",
        variables: [inquiryId],
    })
}

export async function notifyBuyerOfNewOfferSMS(to: string, inquiryId: string) {
    return sendWhatsAppTemplate({
        to,
        templateName: process.env.WHATSAPP_TEMPLATE_NEW_OFFER || "dnd_new_offer_v3",
        variables: [inquiryId],
        urlButtonParams: [inquiryId],
    })
}

export async function notifyBuyerOfAcceptanceSMS(to: string, offerId: string) {
    return sendWhatsAppTemplate({
        to,
        templateName: process.env.WHATSAPP_TEMPLATE_OFFER_ACCEPTED_BUYER || "dnd_offer_accepted_buyer",
        variables: [offerId],
    })
}

export async function notifySellerOfAcceptanceSMS(to: string, offerId: string) {
    return sendWhatsAppTemplate({
        to,
        templateName: process.env.WHATSAPP_TEMPLATE_OFFER_ACCEPTED_SELLER || "dnd_offer_accepted_seller",
        variables: [offerId],
    })
}

export async function notifySellerOfRejectionSMS(to: string, offerId: string) {
    return sendWhatsAppTemplate({
        to,
        templateName: process.env.WHATSAPP_TEMPLATE_OFFER_REJECTED_SELLER || "dnd_offer_rejected_seller_v2",
        variables: [offerId],
    })
}

export async function notifyBuyerOfInquiryClosedSMS(to: string, inquiryId: string) {
    return sendWhatsAppTemplate({
        to,
        templateName: process.env.WHATSAPP_TEMPLATE_INQUIRY_CLOSED || "dnd_inquiry_closed",
        variables: [inquiryId],
    })
}

export async function notifySellerOfInquiryClosedSMS(to: string, inquiryId: string) {
    return sendWhatsAppTemplate({
        to,
        templateName: process.env.WHATSAPP_TEMPLATE_INQUIRY_CLOSED || "dnd_inquiry_closed",
        variables: [inquiryId],
    })
}

export async function notifyBuyerOfInquiryDeletedSMS(to: string, inquiryId: string) {
    return sendWhatsAppTemplate({
        to,
        templateName: process.env.WHATSAPP_TEMPLATE_INQUIRY_DELETED || process.env.WHATSAPP_TEMPLATE_INQUIRY_CLOSED || "dnd_inquiry_deleted",
        variables: [inquiryId],
    })
}

export async function notifySellerOfInquiryDeletedSMS(to: string, inquiryId: string) {
    return sendWhatsAppTemplate({
        to,
        templateName: process.env.WHATSAPP_TEMPLATE_INQUIRY_DELETED || process.env.WHATSAPP_TEMPLATE_INQUIRY_CLOSED || "dnd_inquiry_deleted",
        variables: [inquiryId],
    })
}

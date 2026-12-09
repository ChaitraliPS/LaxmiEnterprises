import { Op } from "sequelize";
import { ExpoLead } from "../models/ExpoLead.js";
import cloudinary, { isCloudinaryConfigured } from "../config/cloudinary.js";
import { WHATSAPP_CLOUD_TEMPLATES } from "../config/whatsappTemplates.js";
import {
  isWhatsAppCloudConfigured,
  isWebhookSignatureValid,
  safeTokenEqual,
  sendTemplateMessage,
  toWhatsAppNumber,
} from "../services/whatsappCloudService.js";
import { ApiError } from "../utils/apiError.js";
import { ApiResponse } from "../utils/apiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";

const cleanMobile = (m = "") => String(m).replace(/\D/g, "").slice(-10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Frontend field names -> database columns
const toColumns = (b) => {
  const c = {};
  const name = b.name ?? b.visitorName;
  if (name !== undefined) c.visitorName = String(name).trim();

  const phone = b.mobile ?? b.contact ?? b.phone;
  if (phone !== undefined) c.contact = cleanMobile(phone);

  const note = b.remark ?? b.notes ?? b.note;
  if (note !== undefined) c.notes = String(note).trim();

  for (const f of ["village", "taluka", "district", "category", "expoName", "email", "status"]) {
    if (b[f] !== undefined) c[f] = typeof b[f] === "string" ? b[f].trim() : b[f];
  }
  if (!c.expoName) c.expoName = "Agri Expo";
  return c;
};

// Extra fields kept inside the extraData JSON column (no migration needed)
const toExtra = (b) => {
  const e = {};
  if (b.date !== undefined) e.visitDate = b.date;
  if (b.whatsappConsent !== undefined) e.whatsappConsent = !!b.whatsappConsent;
  return e;
};

const validate = (c, partial = false) => {
  if (!partial || c.visitorName !== undefined) {
    if (!c.visitorName || c.visitorName.length < 2) throw ApiError.badRequest("Visitor name is required");
  }
  if (!partial || c.village !== undefined) {
    if (!c.village || c.village.length < 2) throw ApiError.badRequest("Village is required");
  }
  if (!partial || c.contact !== undefined) {
    if (!/^[6-9]\d{9}$/.test(c.contact || "")) throw ApiError.badRequest("Enter a valid 10-digit mobile number");
  }
};

const nextLeadId = async () => {
  const leads = await ExpoLead.findAll({ attributes: ["leadId", "id"] });
  let maxN = 0;
  for (const l of leads) {
    const m = String(l.leadId || "").match(/\d+$/);
    if (m) {
      const val = parseInt(m[0], 10);
      if (!isNaN(val) && val > maxN) maxN = val;
    }
    if (l.id && l.id > maxN) maxN = Math.max(maxN, l.id);
  }
  return `EXP-${String(maxN + 1).padStart(3, "0")}`;
};

/** Get all exhibition leads */
export const getLeads = asyncHandler(async (req, res) => {
  const leads = await ExpoLead.findAll({ order: [["createdAt", "DESC"]] });
  return ApiResponse.success(res, leads, "Expo leads retrieved successfully");
});

/** Create a new expo lead */
export const createLead = asyncHandler(async (req, res) => {
  const cols = toColumns(req.body);
  validate(cols);

  const dup = await ExpoLead.findOne({
    where: { contact: cols.contact, expoName: cols.expoName ?? null },
  });
  if (dup) {
    throw ApiError.badRequest(`${cols.contact} is already registered for this expo (${dup.leadId})`);
  }

  const lead = await ExpoLead.create({
    ...cols,
    leadId: await nextLeadId(),
    extraData: { whatsappConsent: true, ...toExtra(req.body) },
  });
  return ApiResponse.created(res, lead, "Expo lead registered successfully");
});

/** Update a lead (edit details or status). There is intentionally no delete. */
export const updateLead = asyncHandler(async (req, res) => {
  const targetId = req.params.id;
  const lead = await ExpoLead.findOne({
    where: {
      [Op.or]: [
        { leadId: targetId },
        ...(!isNaN(targetId) ? [{ id: Number(targetId) }] : []),
      ],
    },
  });
  if (!lead) throw ApiError.notFound(`Lead not found with id: ${targetId}`);

  const cols = toColumns(req.body);
  validate(cols, true);

  if (cols.contact && cols.contact !== lead.contact) {
    const dup = await ExpoLead.findOne({
      where: {
        contact: cols.contact,
        expoName: cols.expoName ?? lead.expoName,
        leadId: { [Op.ne]: lead.leadId },
      },
    });
    if (dup) throw ApiError.badRequest(`${cols.contact} already belongs to ${dup.leadId}`);
  }

  await lead.update({
    ...cols,
    extraData: { ...(lead.extraData || {}), ...toExtra(req.body) },
  });
  return ApiResponse.success(res, lead, "Lead updated successfully");
});

/** Manual mode: log that WhatsApp message(s) were opened for these leads */
export const markWhatsAppBroadcast = asyncHandler(async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) throw ApiError.badRequest("ids[] required");

  const leads = await ExpoLead.findAll({ where: { leadId: ids } });
  const now = new Date().toISOString();
  for (const l of leads) {
    await l.update({
      whatsappBroadcastSent: true,
      status: ["New", "New Lead"].includes(l.status) ? "Followed Up" : l.status,
      extraData: { ...(l.extraData || {}), whatsappSentAt: now },
    });
  }
  return ApiResponse.success(res, leads, "WhatsApp broadcast logged");
});

/** Tells the frontend whether automatic sending is set up, and which templates exist */
export const getBroadcastConfig = asyncHandler(async (req, res) => {
  return ApiResponse.success(
    res,
    {
      configured: isWhatsAppCloudConfigured(),
      dailyLimit: parseInt(process.env.WHATSAPP_DAILY_LIMIT || "250", 10),
      templates: WHATSAPP_CLOUD_TEMPLATES,
    },
    "Broadcast config"
  );
});

/** Automatic mode: send an approved template to a batch of leads via the WhatsApp Cloud API */
export const sendBroadcast = asyncHandler(async (req, res) => {
  if (!isWhatsAppCloudConfigured()) {
    throw ApiError.badRequest("WhatsApp Cloud API is not configured on the server");
  }

  const { ids, templateId, imageUrl, resend = false } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) throw ApiError.badRequest("ids[] required");
  if (ids.length > 50) throw ApiError.badRequest("Send in batches of up to 50 visitors");

  const template = WHATSAPP_CLOUD_TEMPLATES.find((t) => t.id === templateId);
  if (!template) throw ApiError.badRequest("Unknown template");
  if (template.imageHeader && !/^https:\/\//i.test(imageUrl || "")) {
    throw ApiError.badRequest("This template needs a public https image link");
  }

  // Approximate daily cap: count messages accepted by WhatsApp in the last 24 hours
  const dailyLimit = parseInt(process.env.WHATSAPP_DAILY_LIMIT || "250", 10);
  const since = Date.now() - 24 * 60 * 60 * 1000;
  const all = await ExpoLead.findAll({ attributes: ["leadId", "extraData"] });
  const usedToday = all.filter((l) => {
    const x = l.extraData || {};
    return x.whatsappStatus === "sent" && x.whatsappSentAt && new Date(x.whatsappSentAt).getTime() > since;
  }).length;
  let remaining = Math.max(0, dailyLimit - usedToday);

  const leads = await ExpoLead.findAll({ where: { leadId: ids } });
  const results = [];
  const updated = [];

  for (const lead of leads) {
    const j = lead.toJSON();
    const base = { id: j.id, name: j.name };

    if (j.whatsappConsent === false) { results.push({ ...base, status: "skipped", reason: "No consent" }); continue; }
    const to = toWhatsAppNumber(j.mobile);
    if (!to) { results.push({ ...base, status: "skipped", reason: "Invalid number" }); continue; }
    if (lead.whatsappBroadcastSent && !resend) { results.push({ ...base, status: "skipped", reason: "Already sent" }); continue; }
    if (remaining <= 0) { results.push({ ...base, status: "skipped", reason: "Daily limit reached" }); continue; }

    const extra = lead.extraData || {};
    try {
      const messageId = await sendTemplateMessage({
        to,
        template,
        imageUrl,
        values: { name: j.name, expoName: j.expoName, village: j.village, remark: j.remark },
      });
      remaining -= 1;
      await lead.update({
        whatsappBroadcastSent: true,
        status: ["New", "New Lead"].includes(lead.status) ? "Followed Up" : lead.status,
        extraData: {
          ...extra,
          whatsappSentAt: new Date().toISOString(),
          whatsappStatus: "sent", // accepted by WhatsApp (delivery receipts need a webhook)
          whatsappMessageId: messageId,
          whatsappError: null,
        },
      });
      results.push({ ...base, status: "sent" });
    } catch (err) {
      await lead.update({
        extraData: { ...extra, whatsappStatus: "failed", whatsappError: String(err.message).slice(0, 300) },
      });
      results.push({ ...base, status: "failed", reason: err.message });
    }

    updated.push(lead.toJSON());
    await sleep(120); // stay well below Meta's rate limits
  }

  return ApiResponse.success(res, { results, leads: updated }, "Broadcast processed");
});

/** Image upload for WhatsApp campaigns. Stores on Cloudinary and returns a public URL. */
export const uploadMedia = asyncHandler(async (req, res) => {
  if (!req.file) throw ApiError.badRequest("Image file is required");
  if (!isCloudinaryConfigured()) {
    throw ApiError.badRequest("Image storage is not configured on the server (Cloudinary keys missing)");
  }

  const result = await new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder: "laxmi-expo-campaigns", resource_type: "image" },
      (err, uploaded) => (err ? reject(err) : resolve(uploaded))
    );
    stream.end(req.file.buffer);
  });

  return ApiResponse.created(res, { url: result.secure_url }, "Image uploaded");
});

const STATUS_RANK = { failed: 0, sent: 1, delivered: 2, read: 3 };
const OPT_OUT_WORDS = new Set(["STOP", "UNSUBSCRIBE", "OPT OUT", "OPTOUT", "CANCEL"]);

const toIsoTimestamp = (unixSeconds) => {
  const n = Number(unixSeconds);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : new Date().toISOString();
};

const applyStatusUpdate = async (statusItem) => {
  const nextStatus = statusItem?.status;
  if (!nextStatus || !(nextStatus in STATUS_RANK)) return;

  const mobile = cleanMobile(statusItem.recipient_id);
  const candidates = mobile ? await ExpoLead.findAll({ where: { contact: mobile }, order: [["updatedAt", "DESC"]] }) : [];
  const lead = candidates.find((l) => l.extraData?.whatsappMessageId === statusItem.id) || candidates[0];
  if (!lead) return;

  const extra = lead.extraData || {};
  const currentRank = STATUS_RANK[extra.whatsappStatus] ?? -1;
  if (nextStatus !== "failed" && STATUS_RANK[nextStatus] < currentRank) return;

  const errObj = statusItem.errors?.[0];
  await lead.update({
    extraData: {
      ...extra,
      whatsappStatus: nextStatus,
      whatsappStatusUpdatedAt: toIsoTimestamp(statusItem.timestamp),
      ...(statusItem.id && !extra.whatsappMessageId ? { whatsappMessageId: statusItem.id } : {}),
      whatsappError: nextStatus === "failed"
        ? String(errObj?.message || errObj?.title || "Delivery failed").slice(0, 300)
        : null,
    },
  });
};

const applyInboundMessage = async (msg) => {
  const mobile = cleanMobile(msg?.from);
  if (!mobile) return;

  const body = String(msg?.text?.body || msg?.button?.text || msg?.button?.payload || "").trim().toUpperCase();
  if (!OPT_OUT_WORDS.has(body)) return;

  const leads = await ExpoLead.findAll({ where: { contact: mobile } });
  const now = toIsoTimestamp(msg.timestamp);
  for (const lead of leads) {
    await lead.update({
      extraData: {
        ...(lead.extraData || {}),
        whatsappConsent: false,
        whatsappOptOutAt: now,
      },
    });
  }
};

/** Meta WhatsApp webhook verification handshake (GET /api/v1/expo/webhook) */
export const verifyWebhook = (req, res) => {
  const expectedToken = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
  if (!expectedToken) return res.sendStatus(500);

  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && safeTokenEqual(token, expectedToken)) {
    return res.status(200).type("text/plain").send(String(challenge || ""));
  }
  return res.sendStatus(403);
};

/** Meta WhatsApp webhook event receiver for delivery receipts & STOP opt-outs */
export const receiveWebhook = asyncHandler(async (req, res) => {
  if (!isWebhookSignatureValid(req.rawBody, req.headers["x-hub-signature-256"])) {
    return res.sendStatus(403);
  }

  const entries = Array.isArray(req.body?.entry) ? req.body.entry : [];
  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      const val = change?.value || {};
      for (const statusItem of Array.isArray(val.statuses) ? val.statuses : []) {
        await applyStatusUpdate(statusItem);
      }
      for (const msg of Array.isArray(val.messages) ? val.messages : []) {
        await applyInboundMessage(msg);
      }
    }
  }

  return res.status(200).json({ received: true });
});
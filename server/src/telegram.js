import fs from 'node:fs';
import { prisma } from './db.js';
import { linkReferral } from './agents.js';
import { createRegisteredUser, playBonusText, registrationBonusText } from './registration-bonus.js';
import {
  AGENT_DENIED_TEXT,
  agentMenuWelcome,
  clearAgentDraft,
  handleAgentBotMessage,
  takeAgentLinkPending,
} from './agent-bot.js';
import { linkAgentByVerifiedPhone } from './agent-linking.js';

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const BOT_USERNAME = String(process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '');
const API_BASE = `https://api.telegram.org/bot${BOT_TOKEN}`;

let polling = false;
let updateOffset = 0;
const pendingReferrals = new Map();

async function telegramApi(method, payload = {}) {
  const res = await fetch(`${API_BASE}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(data.description || `Telegram ${method} failed`);
  return data.result;
}

/**
 * Send a plain-text message to one chat. Returns false (without throwing) when
 * the bot is not configured, so alerts never break the flow that raised them.
 */
export async function sendTelegramText(chatId, text, extra = {}) {
  if (!BOT_TOKEN || !chatId) return false;
  await telegramApi('sendMessage', {
    chat_id: chatId,
    text: String(text).slice(0, 4000),
    disable_web_page_preview: true,
    ...extra,
  });
  return true;
}

async function handleMyId(message) {
  await telegramApi('sendMessage', {
    chat_id: message.chat.id,
    text:
      `Your Telegram chat ID is: ${message.chat.id}\n\n` +
      'Give this number to the platform owner to receive admin alerts (deposit checks, relay phone status).',
  });
}

function miniAppUrl(startParam) {
  if (BOT_USERNAME) {
    const suffix = startParam ? `?startapp=${encodeURIComponent(startParam)}` : '';
    return `https://t.me/${BOT_USERNAME}${suffix}`;
  }
  return process.env.PUBLIC_URL || 'http://localhost:5173';
}

export function openAppMarkup(startParam) {
  const url = miniAppUrl(startParam);
  if (!/^https:\/\//i.test(url)) return undefined;
  return { inline_keyboard: [[{ text: '🎱 Open Ethio Bingo', url }]] };
}

function cleanPhone(value) {
  return String(value || '').replace(/[^\d+]/g, '').slice(0, 20);
}

/** Send the personalized welcome-bonus promo through the bot. */
export async function sendRegistrationBonusMessage({ telegramId, firstName, amountSantim }) {
  if (!BOT_TOKEN) return { sent: false, simulated: true };
  if (!/^-?\d+$/.test(String(telegramId || ''))) {
    return { sent: false, simulated: false, reason: 'no_telegram_chat' };
  }
  await telegramApi('sendMessage', {
    chat_id: String(telegramId),
    text: registrationBonusText(firstName, amountSantim),
    reply_markup: openAppMarkup(),
  });
  return { sent: true, simulated: false };
}

/** Send a promo DM for a manual admin bonus. */
export async function sendPlayBonusMessage({ telegramId, firstName, amountSantim }) {
  if (!BOT_TOKEN) return { sent: false, simulated: true };
  if (!/^-?\d+$/.test(String(telegramId || ''))) {
    return { sent: false, simulated: false, reason: 'no_telegram_chat' };
  }
  await telegramApi('sendMessage', {
    chat_id: String(telegramId),
    text: playBonusText(firstName, amountSantim),
    reply_markup: openAppMarkup(),
  });
  return { sent: true, simulated: false };
}

/** Deliver manual bonus promos slowly enough for Telegram's rate limits. */
export async function sendPlayBonusMessages(users, amountSantim) {
  if (!BOT_TOKEN) {
    return { sent: 0, failed: 0, total: users.length, simulated: true };
  }
  let sent = 0;
  let failed = 0;
  for (const user of users) {
    try {
      const result = await sendPlayBonusMessage({
        telegramId: user.telegramId,
        firstName: user.firstName,
        amountSantim,
      });
      if (result.sent) sent += 1;
      else failed += 1;
    } catch {
      failed += 1;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return { sent, failed, total: users.length, simulated: false };
}

async function registerStartUser(from, startParam) {
  const telegramId = String(from.id);
  let user = await prisma.user.findUnique({ where: { telegramId } });
  let bonus = 0;
  if (!user) {
    const created = await createRegisteredUser({
      telegramId,
      firstName: from.first_name,
      username: from.username,
    });
    user = created.user;
    bonus = created.bonus;
  } else if ((from.username || null) !== user.username || (from.first_name && from.first_name !== user.firstName)) {
    // Keep @username current: admin alerts can be addressed by @username.
    user = await prisma.user.update({
      where: { id: user.id },
      data: { username: from.username || null, firstName: from.first_name || user.firstName },
    });
  }
  if (startParam && !user.referredByAgentId) {
    await linkReferral(user, startParam);
    user = await prisma.user.findUnique({ where: { id: user.id } });
  }
  return { user, bonus };
}

async function sendAgentMenuIfAgent(chatId, telegramId, chatType) {
  if (chatType && chatType !== 'private') return false;
  try {
    const welcome = await agentMenuWelcome(telegramId);
    if (!welcome) return false;
    await telegramApi('sendMessage', {
      chat_id: chatId,
      disable_web_page_preview: true,
      ...welcome,
    });
    return true;
  } catch (err) {
    console.error('[telegram] agent menu failed', err.message);
    return false;
  }
}

async function handleStart(message) {
  const chatId = message.chat.id;
  clearAgentDraft(chatId);
  const startParam = String(message.text || '').split(/\s+/)[1]?.trim() || '';
  if (startParam) pendingReferrals.set(chatId, startParam);

  const { user, bonus } = await registerStartUser(message.from, startParam);
  if (user?.phone) {
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: `እንኳን ደህና መጡ ወደ Ethio Bingo! 🎱\n\nWelcome back to Ethio Bingo!`,
      reply_markup: openAppMarkup(startParam),
    });
    await sendAgentMenuIfAgent(chatId, String(message.from.id), message.chat?.type);
    return;
  }

  await telegramApi('sendMessage', {
    chat_id: chatId,
    text:
      'እንኳን ደህና መጡ ወደ Ethio Bingo! 🎱\n\n' +
      'ለመመዝገብ የስልክ ቁጥርዎን ያጋሩ። ከታች ያለውን አዝራር ይጫኑ።\n\n' +
      'Welcome to Ethio Bingo! Tap the button below to share your phone number and finish registration.',
    reply_markup: {
      keyboard: [[{ text: '📱 Share phone number / ስልክ ቁጥር አጋራ', request_contact: true }]],
      resize_keyboard: true,
      one_time_keyboard: true,
    },
  });

  if (bonus > 0) {
    await sendRegistrationBonusMessage({
      telegramId: user.telegramId,
      firstName: user.firstName,
      amountSantim: bonus,
    }).catch((err) => console.error('[telegram] registration bonus message failed', err.message));
  }
}

async function handleContact(message) {
  const chatId = message.chat.id;
  const telegramId = String(message.from.id);
  clearAgentDraft(chatId);
  const phone = cleanPhone(message.contact?.phone_number);
  const contactUserId = message.contact?.user_id;
  const ownsContact =
    contactUserId !== undefined &&
    contactUserId !== null &&
    String(contactUserId) === telegramId;
  const linkPending = takeAgentLinkPending(chatId);

  let user = await prisma.user.findUnique({ where: { telegramId } });
  let bonus = 0;
  if (user) {
    user = await prisma.user.update({
      where: { id: user.id },
      data: {
        phone: phone || undefined,
        firstName: message.from.first_name || message.contact?.first_name || undefined,
        username: message.from.username || undefined,
      },
    });
  } else {
    const created = await createRegisteredUser({
      telegramId,
      phone: phone || null,
      firstName: message.from.first_name || message.contact?.first_name,
      username: message.from.username,
    });
    user = created.user;
    bonus = created.bonus;
  }

  const startParam = pendingReferrals.get(chatId) || '';
  if (startParam) {
    await linkReferral(user, startParam);
    pendingReferrals.delete(chatId);
  }

  if (ownsContact && phone) {
    try {
      await linkAgentByVerifiedPhone({ telegramId, phone, from: message.from });
    } catch (err) {
      console.error('[telegram] agent link failed', err.message);
    }
  }

  await telegramApi('sendMessage', {
    chat_id: chatId,
    text: '✅ ስልክ ቁጥርዎ ተመዝግቧል።',
    reply_markup: { remove_keyboard: true },
  });

  await telegramApi('sendMessage', {
    chat_id: chatId,
    text:
      '✅ ስልክ ቁጥርዎ ተመዝግቧል። ወደ Ethio Bingo ለመግባት ከታች ያለውን ይጫኑ።\n\n' +
      '✅ Your phone number is registered. Tap below to open Ethio Bingo.',
    reply_markup: openAppMarkup(startParam),
  });

  const menuSent = await sendAgentMenuIfAgent(chatId, telegramId, message.chat?.type);
  if (linkPending && !menuSent) {
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: AGENT_DENIED_TEXT,
    }).catch((err) => console.error('[telegram] agent deny message failed', err.message));
  }

  if (bonus > 0) {
    await sendRegistrationBonusMessage({
      telegramId: user.telegramId,
      firstName: user.firstName,
      amountSantim: bonus,
    }).catch((err) => console.error('[telegram] registration bonus message failed', err.message));
  }
}

export async function handleUpdate(update) {
  const message = update.message;
  if (!message || !message.from) return;
  if (message.contact) {
    await handleContact(message);
    return;
  }
  const text = String(message.text || '');
  if (text.startsWith('/start')) {
    clearAgentDraft(message.chat?.id);
    await handleStart(message);
    return;
  }
  if (text.startsWith('/myid')) {
    await handleMyId(message);
    return;
  }
  if (!text) return;

  let result;
  try {
    result = await handleAgentBotMessage(message);
  } catch (err) {
    console.error('[telegram] agent menu failed', err.message);
    return;
  }
  if (!result?.handled) return;
  for (const reply of result.replies || []) {
    try {
      await telegramApi('sendMessage', {
        chat_id: message.chat.id,
        text: String(reply.text || '').slice(0, 4000),
        disable_web_page_preview: true,
        ...(reply.reply_markup ? { reply_markup: reply.reply_markup } : {}),
      });
    } catch (err) {
      console.error('[telegram] agent reply failed', err.message);
    }
  }
}

async function pollLoop() {
  while (polling) {
    try {
      const updates = await telegramApi('getUpdates', {
        offset: updateOffset,
        timeout: 30,
        allowed_updates: ['message'],
      });
      for (const update of updates) {
        updateOffset = Math.max(updateOffset, update.update_id + 1);
        handleUpdate(update).catch((err) => console.error('[telegram] update failed', err.message));
      }
    } catch (err) {
      console.error('[telegram] polling failed', err.message);
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}

/**
 * Starts long polling so /start can ask for and store the player's phone
 * number. The Mini App's Telegram contact request is delivered to the bot as a
 * normal contact message, so the same handler covers both entry points.
 */
export function startTelegramBot() {
  if (!BOT_TOKEN || polling) return;
  polling = true;
  console.log('[telegram] phone registration bot started');
  pollLoop();
}

export function stopTelegramBot() {
  polling = false;
}

/**
 * Ask a single player to share their phone number again. Uses the same contact
 * button as the welcome flow, so the reply is stored by handleContact.
 */
export async function requestPhoneFromUser(telegramId) {
  if (!/^-?\d+$/.test(String(telegramId || ''))) {
    throw new Error('This player has no Telegram chat to message.');
  }
  if (!BOT_TOKEN) return { sent: false, simulated: true };

  await telegramApi('sendMessage', {
    chat_id: String(telegramId),
    text:
      'የስልክ ቁጥርዎን እንደገና ያጋሩ። ከታች ያለውን አዝራር ይጫኑ።\n\n' +
      'Please share your phone number to finish registration. Tap the button below.',
    reply_markup: {
      keyboard: [[{ text: '📱 Share phone number / ስልክ ቁጥር አጋራ', request_contact: true }]],
      resize_keyboard: true,
      one_time_keyboard: true,
    },
  });
  return { sent: true, simulated: false };
}

const PHOTO_CAPTION_LIMIT = 1024;
const MESSAGE_LIMIT = 4096;

/**
 * Send one broadcast message to one Telegram chat. A short text is the photo
 * caption. A long text is sent as a second message after the photo, because
 * Telegram rejects photo captions longer than 1024 characters. If Telegram
 * cannot fetch the photo, the message falls back to one text message with the
 * image link.
 */
export async function deliverBroadcastMessage(chatId, text, photo = null, fetchImpl = globalThis.fetch) {
  const call = (method, payload) =>
    fetchImpl(`${API_BASE}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

  if (photo) {
    const shortCaption = text.length <= PHOTO_CAPTION_LIMIT;
    const photoPayload = shortCaption
      ? { chat_id: chatId, photo, caption: text }
      : { chat_id: chatId, photo };
    const res = await call('sendPhoto', photoPayload);
    if (res.ok) {
      if (shortCaption) return true;
      const textRes = await call('sendMessage', {
        chat_id: chatId,
        text: text.slice(0, MESSAGE_LIMIT),
        disable_web_page_preview: true,
      });
      return Boolean(textRes?.ok);
    }
    if (res.status === 403) return false;
  }

  const body = photo
    ? `${text.slice(0, Math.max(0, MESSAGE_LIMIT - photo.length - 2))}\n\n${photo}`
    : text;
  const res = await call('sendMessage', {
    chat_id: chatId,
    text: String(body).slice(0, MESSAGE_LIMIT),
    disable_web_page_preview: !photo,
  });
  return Boolean(res?.ok);
}

let broadcastJob = null;

function broadcastSnapshot() {
  return broadcastJob ? { ...broadcastJob, sending: broadcastJob.status === 'sending' } : null;
}

/** Latest broadcast progress, or null when none has run since startup. */
export function getBroadcastJob() {
  return broadcastSnapshot();
}

async function runBroadcast(job, users, text, staffId, photo) {
  try {
    if (BOT_TOKEN) {
      for (const user of users) {
        if (!/^-?\d+$/.test(String(user.telegramId || ''))) {
          job.failed += 1;
          continue;
        }
        try {
          if (await deliverBroadcastMessage(user.telegramId, text, photo)) job.sent += 1;
          else job.failed += 1;
        } catch {
          job.failed += 1;
        }
        // Telegram allows about 30 messages per second across chats.
        await new Promise((r) => setTimeout(r, 40));
      }
    }
    job.status = 'done';
  } catch (err) {
    job.status = 'failed';
    job.error = err.message || 'Broadcast failed';
  } finally {
    job.finishedAt = new Date().toISOString();
    try {
      await prisma.adminAction.create({
        data: {
          staffId,
          actionType: 'broadcast',
          details: JSON.stringify({
            simulated: !BOT_TOKEN,
            total: users.length,
            sent: job.sent,
            failed: job.failed,
            hasImage: Boolean(photo),
            text: text.slice(0, 300),
            error: job.error || undefined,
          }),
        },
      });
    } catch (err) {
      console.error('[broadcast] audit log failed:', err.message);
    }
  }
}

/**
 * Start a broadcast in the background so a long send never times out the admin
 * request. One broadcast runs at a time; callers check getBroadcastJob() first.
 * When no bot token is configured the broadcast is recorded as simulated.
 */
export async function startBroadcastTelegram(text, staffId = null, imageUrl = null) {
  if (broadcastJob?.status === 'sending') return null;
  const job = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    status: 'sending',
    total: 0,
    sent: 0,
    failed: 0,
    simulated: !BOT_TOKEN,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
  };
  broadcastJob = job;

  let users;
  try {
    users = await prisma.user.findMany({
      where: { isBanned: false },
      select: { telegramId: true },
    });
  } catch (err) {
    job.status = 'failed';
    job.error = err.message || 'Could not load players.';
    job.finishedAt = new Date().toISOString();
    return broadcastSnapshot();
  }

  job.total = users.length;
  const photo = imageUrl && /^https?:\/\//i.test(imageUrl) ? imageUrl : null;
  void runBroadcast(job, users, text, staffId, photo);
  return broadcastSnapshot();
}

const VIDEO_CAPTION_LIMIT = 1024;

async function callTelegramVideo(fetchImpl, init) {
  const res = await fetchImpl(`${API_BASE}/sendVideo`, init);
  const data = await res.json().catch(() => ({}));
  return {
    ok: Boolean(res.ok && data.ok),
    status: res.status,
    description: data.description || '',
    retryAfter: data?.parameters?.retry_after || 0,
    fileId: data?.result?.video?.file_id || data?.result?.document?.file_id || null,
  };
}

// One video upload for the first reachable chat. Telegram returns a file_id
// that the rest of the broadcast can reuse, so the 38 MB file is sent once.
async function sendVideoUpload(chatId, videoBuffer, caption, fetchImpl = globalThis.fetch) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('caption', caption.slice(0, VIDEO_CAPTION_LIMIT));
  form.append('supports_streaming', 'true');
  form.append('video', new Blob([videoBuffer], { type: 'video/mp4' }), 'ethio-bingo-fish.mp4');
  return callTelegramVideo(fetchImpl, { method: 'POST', body: form });
}

async function sendVideoFileId(chatId, fileId, caption, fetchImpl = globalThis.fetch) {
  return callTelegramVideo(
    fetchImpl,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: String(chatId),
        video: fileId,
        caption: caption.slice(0, VIDEO_CAPTION_LIMIT),
      }),
    },
  );
}

async function runBroadcastVideo(job, users, caption, staffId, videoPath, deleteFile) {
  try {
    if (BOT_TOKEN) {
      const videoBuffer = await fs.promises.readFile(videoPath);
      let fileId = null;
      for (const user of users) {
        const chatId = String(user.telegramId || '');
        if (!/^-?\d+$/.test(chatId)) {
          job.failed += 1;
          continue;
        }
        let delivered = false;
        for (let attempt = 0; attempt < 2 && !delivered; attempt += 1) {
          const result = fileId
            ? await sendVideoFileId(chatId, fileId, caption)
            : await sendVideoUpload(chatId, videoBuffer, caption);
          if (result.ok) {
            if (!fileId && result.fileId) fileId = result.fileId;
            delivered = true;
            break;
          }
          if (result.status === 429 && attempt === 0) {
            const waitSec = Math.min(60, Math.max(1, Number(result.retryAfter) || 2));
            await new Promise((resolve) => setTimeout(resolve, waitSec * 1000));
            continue;
          }
          // Bad or blocked chats, and rate limits that stay after one retry,
          // are per-user failures. Keep sending to the other users.
          if (result.status === 400 || result.status === 403 || result.status === 429) break;
          throw new Error(result.description || `Telegram rejected the video (${result.status}).`);
        }
        if (delivered) job.sent += 1;
        else job.failed += 1;
        // Telegram allows about 30 messages per second across chats.
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    }
    job.status = 'done';
  } catch (err) {
    job.status = 'failed';
    job.error = err.message || 'Video post failed';
  } finally {
    job.finishedAt = new Date().toISOString();
    if (deleteFile) fs.promises.unlink(videoPath).catch(() => {});
    try {
      await prisma.adminAction.create({
        data: {
          staffId,
          actionType: 'broadcast_video',
          details: JSON.stringify({
            simulated: !BOT_TOKEN,
            total: users.length,
            sent: job.sent,
            failed: job.failed,
            hasVideo: true,
            text: caption.slice(0, 300),
            error: job.error || undefined,
          }),
        },
      });
    } catch (err) {
      console.error('[broadcast] video audit log failed:', err.message);
    }
  }
}

/**
 * Send one video post to every active bot user. This is a Telegram post only;
 * it does not change the in-app ad. The uploaded file is removed after send.
 */
export async function startBroadcastVideo(caption, staffId, videoPath, { deleteFile = true } = {}) {
  if (broadcastJob?.status === 'sending') return null;
  const job = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    status: 'sending',
    type: 'video',
    total: 0,
    sent: 0,
    failed: 0,
    simulated: !BOT_TOKEN,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
  };
  broadcastJob = job;

  let users;
  try {
    // Newest players first: old seeded demo accounts have fake chat ids that
    // Telegram rejects. The first real chat receives the one video upload,
    // and every other user gets the returned file_id.
    users = await prisma.user.findMany({
      where: { isBanned: false },
      select: { telegramId: true },
      orderBy: { createdAt: 'desc' },
    });
  } catch (err) {
    job.status = 'failed';
    job.error = err.message || 'Could not load players.';
    job.finishedAt = new Date().toISOString();
    if (deleteFile) fs.promises.unlink(videoPath).catch(() => {});
    return broadcastSnapshot();
  }

  job.total = users.length;
  void runBroadcastVideo(job, users, caption, staffId, videoPath, deleteFile);
  return broadcastSnapshot();
}

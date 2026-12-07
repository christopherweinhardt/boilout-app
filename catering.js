const { WebClient } = require('@slack/web-api');
const fs = require('node:fs/promises');
const path = require('node:path');
const OpenAI = require('openai');
const { getTodayDateString } = require('./machines');
const {
  DATA_DIR,
  DEFAULT_TIMEZONE,
  ensureWorkspaceDir,
} = require('./workspace-store');

const REMINDER_HOUR = 9;
const CATCHUP_MINUTE_END = 15;
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MODEL = 'gpt-4.1-mini';
const NO_DATE_REPLY =
  "I couldn't tell the pickup date, so I won't post a 9 AM reminder.";
const CATERING_CANCEL_ACTION = 'catering_cancel';
const CATERING_DISMISS_ACTION = 'catering_dismiss';

const READABLE_MIME = {
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/png': 'image/png',
  'image/webp': 'image/webp',
  'image/gif': 'image/gif',
};

const EXTRACTION_SCHEMA = {
  name: 'catering_order',
  strict: true,
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      is_new_catering_order: { type: 'boolean' },
      pickup_date: { type: ['string', 'null'] },
      pickup_time: { type: ['string', 'null'] },
      customer_name: { type: ['string', 'null'] },
      customer_phone: { type: ['string', 'null'] },
      guest_count: { type: ['integer', 'null'] },
      paper_goods: { type: ['boolean', 'null'] },
      items: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string' },
            quantity: { type: ['string', 'null'] },
            price: { type: ['string', 'null'] },
          },
          required: ['name', 'quantity', 'price'],
        },
      },
      total: { type: ['string', 'null'] },
    },
    required: [
      'is_new_catering_order',
      'pickup_date',
      'pickup_time',
      'customer_name',
      'customer_phone',
      'guest_count',
      'paper_goods',
      'items',
      'total',
    ],
  },
};

const SYSTEM_PROMPT = [
  'You extract Chick-fil-A catering pickup orders from Slack messages.',
  'A message is a new catering order only when it announces a catering pickup, either in text or in a receipt image. It includes a pickup time, a customer, a guest count, or an item list.',
  'It is not a new catering order when it is chatter, a thank-you, a question, a status update, or discussion that does not itself contain a new order.',
  'Resolve relative dates such as today, tomorrow, and weekday names against the calendar date in the user message. pickup_date must be YYYY-MM-DD, or null if you cannot tell the date.',
  'pickup_time is the clock time as written, such as "5:30 PM", or null.',
  'guest_count is an integer or null.',
  'paper_goods is true, false, or null.',
  'items are food and drink lines only, not tax or subtotal. quantity and price are strings as printed, or null.',
  'total is the order total as printed, such as "$70.63", or null.',
  'Copy only details that appear in the message or image. Leave unknown fields null.',
].join('\n');

const chains = new Map();
const inFlight = new Map();
let openaiClient = null;
let warnedMissingKey = false;

function withStore(teamId, fn) {
  const prev = chains.get(teamId) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  chains.set(teamId, run);
  return run;
}

function ordersPath(teamId) {
  return path.join(DATA_DIR, teamId, 'catering-orders.json');
}

function zonedHourMinute(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  let hour = Number(parts.find((part) => part.type === 'hour')?.value);
  const minute = Number(parts.find((part) => part.type === 'minute')?.value);
  if (hour === 24) hour = 0;
  return { hour, minute };
}

function addCalendarDays(ymd, days) {
  const [year, month, day] = ymd.split('-').map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function reminderDecision(
  pickupDate,
  now = new Date(),
  clockTimezone = DEFAULT_TIMEZONE,
) {
  const today = getTodayDateString(now, clockTimezone);
  if (pickupDate > today) return 'ahead';
  if (pickupDate < today) return 'past';
  const { hour } = zonedHourMinute(now, clockTimezone);
  return hour < REMINDER_HOUR ? 'ahead' : 'late';
}

function reminderStillAhead(
  pickupDate,
  now = new Date(),
  clockTimezone = DEFAULT_TIMEZONE,
) {
  return reminderDecision(pickupDate, now, clockTimezone) === 'ahead';
}

function isCateringCatchUpWindow(
  now = new Date(),
  clockTimezone = DEFAULT_TIMEZONE,
) {
  const { hour, minute } = zonedHourMinute(now, clockTimezone);
  return hour === REMINDER_HOUR && minute <= CATCHUP_MINUTE_END;
}

function normalizeName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function normalizeTime(time) {
  return String(time || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');
}

function isDuplicateCateringOrder(orders, candidate) {
  const name = normalizeName(candidate.customer_name);
  const time = normalizeTime(candidate.pickup_time);
  if (!candidate.pickup_date || !name || !time) return false;
  return orders.some(
    (order) =>
      order.status !== 'cancelled' &&
      order.pickup_date === candidate.pickup_date &&
      normalizeName(order.customer_name) === name &&
      normalizeTime(order.pickup_time) === time,
  );
}

function escapeMrkdwn(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatCalendarDate(ymd) {
  const [, month, day] = ymd.split('-').map(Number);
  const monthNames = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ];
  return `${monthNames[month - 1]} ${day}`;
}

function appendOrderDetails(lines, order) {
  const customer = [order.customer_name, order.customer_phone]
    .filter(Boolean)
    .map(escapeMrkdwn);
  if (customer.length > 0) lines.push(`Customer: ${customer.join(' · ')}`);
  if (typeof order.guest_count === 'number') {
    lines.push(`Guests: ${order.guest_count}`);
  }
  if (typeof order.paper_goods === 'boolean') {
    lines.push(`Paper goods: ${order.paper_goods ? 'Yes' : 'No'}`);
  }

  const itemLines = (order.items || [])
    .filter((item) => item?.name)
    .map((item) => {
      const qty = item.quantity ? `${escapeMrkdwn(item.quantity)} × ` : '';
      const price = item.price ? ` — ${escapeMrkdwn(item.price)}` : '';
      return `• ${qty}${escapeMrkdwn(item.name)}${price}`;
    });
  if (itemLines.length > 0) lines.push('', ...itemLines);
  if (order.total) lines.push('', `Total: ${escapeMrkdwn(order.total)}`);
}

function formatCateringReminder(order) {
  const when = order.pickup_time
    ? `today at ${escapeMrkdwn(order.pickup_time)}`
    : 'today';
  const lines = [`*Catering pickup ${when}*`];
  appendOrderDetails(lines, order);
  if (order.permalink) {
    const url = String(order.permalink)
      .replace(/&/g, '&amp;')
      .replace(/>/g, '');
    lines.push(`<${url}|Original message>`);
  }
  if (order.mentions?.length) lines.push('', order.mentions.join(' '));
  return lines.join('\n');
}

function formatParsedOrderConfirmation(order, now = new Date()) {
  const today = getTodayDateString(now, DEFAULT_TIMEZONE);
  const isToday = order.pickup_date === today;
  const dateLabel = isToday ? 'today' : formatCalendarDate(order.pickup_date);
  const when = order.pickup_time
    ? `${dateLabel} at ${escapeMrkdwn(order.pickup_time)}`
    : dateLabel;
  const lines = [
    `I'll post a reminder here at 9:00 AM Eastern ${isToday ? 'today' : `on ${dateLabel}`}.`,
    '',
    `*Catering pickup ${when}*`,
  ];
  appendOrderDetails(lines, order);
  return lines.join('\n');
}

function confirmationBlocks(order) {
  const text = formatParsedOrderConfirmation(order);
  const sectionText = text.length <= 2900 ? text : `${text.slice(0, 2890)}…`;
  return [
    { type: 'section', text: { type: 'mrkdwn', text: sectionText } },
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          action_id: CATERING_DISMISS_ACTION,
          text: { type: 'plain_text', text: 'Dismiss', emoji: true },
          value: order.id,
        },
        {
          type: 'button',
          action_id: CATERING_CANCEL_ACTION,
          text: { type: 'plain_text', text: 'Cancel', emoji: true },
          style: 'danger',
          value: order.id,
        },
      ],
    },
  ];
}

function messageDate(ts) {
  const seconds = Number(String(ts).split('.')[0]);
  if (!Number.isFinite(seconds)) return new Date();
  return new Date(seconds * 1000);
}

function isThreadReply(message) {
  return Boolean(message.thread_ts && message.thread_ts !== message.ts);
}

function extractMentions(text) {
  if (!text) return [];
  const matches = text.match(
    /<@[A-Z0-9]+(?:\|[^>]+)?>|<!channel>|<!here>|<!everyone>|<!subteam\^[^>]+>/g,
  );
  return [...new Set(matches || [])];
}

function isImageFile(file) {
  if (
    typeof file?.mimetype === 'string' &&
    file.mimetype.startsWith('image/')
  ) {
    return true;
  }
  const type = String(file?.filetype || '').toLowerCase();
  return ['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'heif'].includes(type);
}

function fileMime(file) {
  if (file?.mimetype && READABLE_MIME[file.mimetype]) {
    return READABLE_MIME[file.mimetype];
  }
  const type = String(file?.filetype || '').toLowerCase();
  if (type === 'jpg' || type === 'jpeg') return 'image/jpeg';
  if (type === 'png') return 'image/png';
  if (type === 'gif') return 'image/gif';
  if (type === 'webp') return 'image/webp';
  return null;
}

function cleanString(value, max) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

function cleanCount(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < 0 || value > 10000) return null;
  return value;
}

function cleanItems(items) {
  if (!Array.isArray(items)) return [];
  return items
    .filter((item) => item && typeof item.name === 'string' && item.name.trim())
    .slice(0, 30)
    .map((item) => ({
      name: item.name.trim().slice(0, 200),
      quantity: cleanString(item.quantity, 40),
      price: cleanString(item.price, 40),
    }));
}

function parsePickupDate(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return null;
  }
  return match[0];
}

function normalizeExtraction(raw) {
  return {
    is_new_catering_order: Boolean(raw?.is_new_catering_order),
    pickup_date: parsePickupDate(raw?.pickup_date),
    pickup_time: cleanString(raw?.pickup_time, 40),
    customer_name: cleanString(raw?.customer_name, 120),
    customer_phone: cleanString(raw?.customer_phone, 40),
    guest_count: cleanCount(raw?.guest_count),
    paper_goods: typeof raw?.paper_goods === 'boolean' ? raw.paper_goods : null,
    items: cleanItems(raw?.items),
    total: cleanString(raw?.total, 40),
  };
}

function getOpenAI() {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    if (!warnedMissingKey) {
      console.error(
        'OPENAI_API_KEY is not set; catering order extraction is disabled.',
      );
      warnedMissingKey = true;
    }
    return null;
  }
  if (!openaiClient) openaiClient = new OpenAI({ apiKey });
  return openaiClient;
}

async function loadStore(teamId) {
  try {
    const raw = JSON.parse(await fs.readFile(ordersPath(teamId), 'utf8'));
    return {
      processed: Array.isArray(raw.processed) ? raw.processed : [],
      orders: Array.isArray(raw.orders) ? raw.orders : [],
    };
  } catch (err) {
    if (err.code === 'ENOENT') return { processed: [], orders: [] };
    throw err;
  }
}

function pruneStore(store, today) {
  const cutoff = addCalendarDays(today, -60);
  store.orders = store.orders.filter((order) => {
    if (order.status === 'scheduled') return true;
    if (!order.pickup_date) return false;
    return order.pickup_date >= cutoff;
  });
  if (store.processed.length > 400) {
    store.processed = store.processed.slice(-400);
  }
}

async function saveStore(teamId, store) {
  await ensureWorkspaceDir(teamId);
  const dest = ordersPath(teamId);
  const tmp = `${dest}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(store, null, 2)}\n`);
  await fs.rename(tmp, dest);
}

async function alreadyProcessed(teamId, ts) {
  return withStore(teamId, async () => {
    const store = await loadStore(teamId);
    return store.processed.some((entry) => entry.ts === ts);
  });
}

async function remember(teamId, ts, result) {
  await withStore(teamId, async () => {
    const store = await loadStore(teamId);
    if (store.processed.some((entry) => entry.ts === ts)) return;
    store.processed.push({ ts, result });
    pruneStore(store, getTodayDateString(new Date(), DEFAULT_TIMEZONE));
    await saveStore(teamId, store);
  });
}

async function saveOrder(teamId, order) {
  return withStore(teamId, async () => {
    const store = await loadStore(teamId);
    if (store.processed.some((entry) => entry.ts === order.id))
      return 'already';
    if (isDuplicateCateringOrder(store.orders, order)) {
      store.processed.push({ ts: order.id, result: 'duplicate' });
      pruneStore(store, getTodayDateString(new Date(), DEFAULT_TIMEZONE));
      await saveStore(teamId, store);
      return 'duplicate';
    }
    store.orders.push(order);
    store.processed.push({ ts: order.id, result: 'order' });
    pruneStore(store, getTodayDateString(new Date(), DEFAULT_TIMEZONE));
    await saveStore(teamId, store);
    return 'saved';
  });
}

async function slackGet(url, token) {
  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    const res = await fetch(current, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      await res.arrayBuffer().catch(() => {});
      if (!location) throw new Error('redirect without location');
      current = new URL(location, current).href;
      continue;
    }
    return res;
  }
  throw new Error('too many redirects');
}

async function downloadSlackFile(url, token) {
  const res = await slackGet(url, token);
  if (!res.ok) throw new Error(`download failed: ${res.status}`);
  const type = res.headers.get('content-type') || '';
  if (type.includes('text/html'))
    throw new Error('file download returned html');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length === 0) throw new Error('empty image');
  if (buf.length > MAX_IMAGE_BYTES) throw new Error('image too large');
  return buf;
}

async function resolveFile(file, client) {
  if (file.url_private_download || file.url_private || !file.id || !client) {
    return file;
  }
  try {
    const info = await client.files.info({ file: file.id });
    return info.file || file;
  } catch (err) {
    console.error(
      'Catering files.info failed:',
      err?.data?.error || err.message,
    );
    return file;
  }
}

async function downloadImages(message, client, token) {
  const files = Array.isArray(message.files) ? message.files : [];
  const images = [];
  let sawImage = false;
  for (const file of files) {
    if (!isImageFile(file)) continue;
    sawImage = true;
    if (images.length >= MAX_IMAGES) continue;
    const mime = fileMime(file);
    if (!mime || !token) continue;
    try {
      const resolved = await resolveFile(file, client);
      const url = resolved.url_private_download || resolved.url_private;
      if (!url) continue;
      const buf = await downloadSlackFile(url, token);
      images.push({ mime, base64: buf.toString('base64') });
    } catch (err) {
      console.error('Catering image download failed:', err.message);
    }
  }
  return { images, sawImage };
}

function buildUserPrompt({
  postedAt,
  timeZone,
  calendarDate,
  text,
  imageNote,
}) {
  return [
    `Posted at: ${postedAt}`,
    `Timezone: ${timeZone}`,
    `Calendar date of this message: ${calendarDate}`,
    'Resolve today, tomorrow, and weekday names against that calendar date.',
    imageNote,
    'Message text:',
    text.trim() || '(no text)',
  ]
    .filter(Boolean)
    .join('\n');
}

async function extractCateringOrder({
  text,
  images,
  postedAt,
  timeZone,
  calendarDate,
  imageNote,
}) {
  const client = getOpenAI();
  if (!client) return null;
  const content = [
    {
      type: 'text',
      text: buildUserPrompt({
        postedAt,
        timeZone,
        calendarDate,
        text,
        imageNote,
      }),
    },
  ];
  for (const image of images) {
    content.push({
      type: 'image_url',
      image_url: {
        url: `data:${image.mime};base64,${image.base64}`,
        detail: 'high',
      },
    });
  }
  const completion = await client.chat.completions.create({
    model: process.env.OPENAI_MODEL || DEFAULT_MODEL,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: EXTRACTION_SCHEMA,
    },
  });
  const raw = completion.choices[0]?.message?.content;
  if (!raw) return { error: 'empty' };
  return { order: normalizeExtraction(JSON.parse(raw)) };
}

async function extractWithRetry(args) {
  try {
    return await extractCateringOrder(args);
  } catch (err) {
    console.error('Catering extraction failed, retrying:', err.message);
    return extractCateringOrder(args);
  }
}

async function lookupPermalink(client, channel, ts) {
  if (!client) return null;
  try {
    const result = await client.chat.getPermalink({
      channel,
      message_ts: ts,
    });
    return result.permalink || null;
  } catch (err) {
    console.error(
      'Catering permalink lookup failed:',
      err?.data?.error || err.message,
    );
    return null;
  }
}

async function postThread(client, message, text) {
  await client.chat.postMessage({
    channel: message.channel,
    thread_ts: message.ts,
    text,
  });
}

async function postAuthorConfirmation(client, message, order) {
  if (!client || !message.user) return;
  await client.chat.postEphemeral({
    channel: message.channel,
    user: message.user,
    text: formatParsedOrderConfirmation(order),
    blocks: confirmationBlocks(order),
  });
}

async function cancelCateringOrder(teamId, orderId, userId) {
  return withStore(teamId, async () => {
    const store = await loadStore(teamId);
    const order = store.orders.find((item) => item.id === orderId);
    if (!order) return 'missing';
    if (order.user && userId && order.user !== userId) return 'forbidden';
    if (order.status === 'reminded') return 'reminded';
    if (order.status === 'cancelled') return 'cancelled';
    order.status = 'cancelled';
    order.cancelled_at = new Date().toISOString();
    await saveStore(teamId, store);
    return 'cancelled';
  });
}

async function handleCateringDismiss({ respond }) {
  if (!respond) return;
  await respond({ delete_original: true });
}

async function handleCateringCancel({ teamId, orderId, userId, respond }) {
  if (!teamId || !orderId || !respond) return;
  const result = await cancelCateringOrder(teamId, orderId, userId);
  const text = {
    cancelled: 'Cancelled. No 9 AM reminder will be posted for this order.',
    reminded: 'This reminder was already posted.',
    missing: 'That reminder could not be found.',
    forbidden: 'Only the person who posted the order can cancel it.',
  }[result];
  if (!text) return;
  await respond({
    replace_original: result !== 'forbidden',
    text,
  });
}

async function processCateringMessage({
  message,
  client,
  teamId,
  timezone,
  token,
}) {
  if (!teamId || !message?.ts || isThreadReply(message)) return;
  if (await alreadyProcessed(teamId, message.ts)) return;
  if (!getOpenAI()) return;

  const botToken = token || client?.token;
  const text = typeof message.text === 'string' ? message.text : '';
  const { images, sawImage } = await downloadImages(message, client, botToken);
  if (!text.trim() && images.length === 0) {
    if (sawImage) {
      console.error(`Catering message ${message.ts}: image could not be read`);
    }
    return;
  }

  const posted = messageDate(message.ts);
  const timeZone = timezone || DEFAULT_TIMEZONE;
  let extracted;
  try {
    extracted = await extractWithRetry({
      text,
      images,
      postedAt: new Intl.DateTimeFormat('en-US', {
        timeZone,
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short',
      }).format(posted),
      timeZone,
      calendarDate: getTodayDateString(posted, timeZone),
      imageNote:
        sawImage && images.length === 0
          ? 'An image was attached but could not be read.'
          : null,
    });
  } catch (err) {
    console.error(`Catering extraction failed for ${message.ts}:`, err.message);
    return;
  }
  if (!extracted) return;
  if (extracted.error) {
    console.error(
      `Catering extraction returned unusable output for ${message.ts}`,
    );
    await remember(teamId, message.ts, 'error');
    return;
  }

  const orderDetails = extracted.order;
  if (!orderDetails.is_new_catering_order) {
    await remember(teamId, message.ts, 'ignore');
    console.log(`Catering message ${message.ts}: not an order`);
    return;
  }
  if (!orderDetails.pickup_date) {
    try {
      await postThread(client, message, NO_DATE_REPLY);
    } catch (err) {
      console.error(
        'Catering no-date reply failed:',
        err?.data?.error || err.message,
      );
      return;
    }
    await remember(teamId, message.ts, 'no_date');
    console.log(`Catering message ${message.ts}: no pickup date`);
    return;
  }

  // 9:00 America/New_York matches the cron clock.
  const decision = reminderDecision(
    orderDetails.pickup_date,
    new Date(),
    DEFAULT_TIMEZONE,
  );
  if (decision !== 'ahead') {
    await remember(teamId, message.ts, decision);
    console.log(
      `Catering message ${message.ts}: ${decision} ${orderDetails.pickup_date}`,
    );
    return;
  }

  const permalink = await lookupPermalink(client, message.channel, message.ts);
  const order = {
    id: message.ts,
    channel: message.channel,
    user: message.user || null,
    mentions: extractMentions(text),
    permalink,
    pickup_date: orderDetails.pickup_date,
    pickup_time: orderDetails.pickup_time,
    customer_name: orderDetails.customer_name,
    customer_phone: orderDetails.customer_phone,
    guest_count: orderDetails.guest_count,
    paper_goods: orderDetails.paper_goods,
    items: orderDetails.items,
    total: orderDetails.total,
    created_at: new Date().toISOString(),
    status: 'scheduled',
    reminded_at: null,
  };
  const outcome = await saveOrder(teamId, order);
  console.log(
    `Catering message ${message.ts}: ${outcome} ${orderDetails.pickup_date}`,
  );
  if (outcome !== 'saved') return;
  try {
    await postAuthorConfirmation(client, message, order);
  } catch (err) {
    console.error(
      'Catering confirmation failed:',
      err?.data?.error || err.message,
    );
  }
}

function handleCateringMessage(args) {
  const key = `${args.teamId}:${args.message?.ts}`;
  const existing = inFlight.get(key);
  if (existing) return existing;
  const run = processCateringMessage(args).finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

async function postDueCateringReminders({
  teamId,
  channelId,
  token,
  timezone = DEFAULT_TIMEZONE,
}) {
  if (!teamId || !channelId || !token) return;
  const today = getTodayDateString(new Date(), timezone);
  await withStore(teamId, async () => {
    const store = await loadStore(teamId);
    const due = store.orders.filter(
      (order) =>
        order.status === 'scheduled' &&
        !order.reminded_at &&
        order.pickup_date === today,
    );
    if (due.length === 0) return;
    const api = new WebClient(token, { teamId });
    for (const order of due) {
      const text = formatCateringReminder(order);
      console.log(
        `Posting catering reminder ${order.id} for ${teamId} on ${order.pickup_date}`,
      );
      const payload = { channel: channelId, text };
      if (text.length <= 2900) {
        payload.blocks = [{ type: 'section', text: { type: 'mrkdwn', text } }];
      }
      try {
        await api.chat.postMessage(payload);
      } catch (err) {
        console.error(
          `Catering reminder ${order.id} failed:`,
          err?.data?.error || err.message,
        );
        continue;
      }
      order.status = 'reminded';
      order.reminded_at = new Date().toISOString();
      await saveStore(teamId, store);
    }
  });
}

module.exports = {
  handleCateringMessage,
  postDueCateringReminders,
  isCateringCatchUpWindow,
  reminderStillAhead,
  formatCateringReminder,
  formatParsedOrderConfirmation,
  confirmationBlocks,
  CATERING_CANCEL_ACTION,
  CATERING_DISMISS_ACTION,
  handleCateringCancel,
  handleCateringDismiss,
  isDuplicateCateringOrder,
  extractMentions,
};

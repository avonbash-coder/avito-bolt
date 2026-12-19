import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import { corsPreflight, resolveCors } from "../_shared/cors.ts";
import { inQuietHours } from "../_shared/rate-limit.ts";

/*
 * avito-sync — импорт чатов и сообщений из мессенджера Авито в базу.
 *
 * СЕКРЕТЫ: APP_SHARED_SECRET, AVITO_CLIENT_ID, AVITO_CLIENT_SECRET,
 *          AVITO_USER_ID (необязателен — user id определяется автоматически
 *          через /core/v1/accounts/self, секрет остаётся запасным),
 *          SITE_ORIGIN (необязателен).
 *
 * CORS: общий _shared/cors.ts (фикс 403 из APK) — preflight OPTIONS
 * обрабатывается самой первой строкой (до проверки X-App-Secret),
 * WebView-origin приложения (https://localhost, capacitor://localhost)
 * разрешены всегда, при незаданном SITE_ORIGIN действует fallback «*».
 *
 * Источник полей списка чатов — официальная схема Avito OpenAPI:
 *   GET /messenger/v2/accounts/{user_id}/chats
 *   users[].name / users[].public_user_profile.avatar,
 *   context.value.title / price_string / images.main,
 *   last_message.content / created / direction.
 * В схеме нет online, unread_count и read у last_message, поэтому:
 *   - online → false (без зелёной точки);
 *   - unread_count → считаем по messages[].is_read === false;
 *   - last_message_read → messages[].read > 0 у последнего исходящего.
 *
 * Список чатов читается страницами, чтобы в базу попадали все диалоги,
 * а не только первые 50. Полная синхронизация ограничена окном
 * SYNC_CHAT_MAX_AGE_DAYS (по умолчанию 7 дней), чтобы не дёргать Авито и
 * не забивать базу. Открытие конкретного чата (body.chatId) окно не ограничивает.
 * avito_chat_id из ignored_chats не импортируется: так удалённые вручную чаты
 * не возвращаются.
 * Сообщения подтягиваются для свежих чатов; у старых превью берётся из списка,
 * история догружается при открытии диалога.
 *
 * Служебные чаты (chat.type / chat_types / context.type = support/system/a2u)
 * не импортируются и не обновляются. Старые строки не удаляются.
 *
 * Системные уведомления Авито (type=system, автор-система, текст про подписку
 * с API мессенджера) не импортируются и не участвуют в last_message_text,
 * unread_count и needs_attention. Обычные text/image/link/item сохраняются.
 *
 * Автопилот: если последнее реальное сообщение — входящее и после него нет
 * исходящего, при autopilot_enabled=true вызывается ai-chat. Системные
 * уведомления не считаются последним сообщением. Входящее импортируется
 * avito-sync до вызова, ai-chat получает skipBuyerInsert=true — дублей нет.
 * Уже импортированное входящее без ответа догоняется; при сбое ai-chat
 * действует 10-минутный cooldown. В логи пишутся call/skip и причина.
 */

function jsonResponse(payload: unknown, status = 200, cors: Record<string, string> = {}) {
  return new Response(JSON.stringify(payload), {
    status, headers: { ...cors, "Content-Type": "application/json", "Vary": "Origin" },
  });
}

function accessError(req: Request): string | null {
  const expected = Deno.env.get("APP_SHARED_SECRET");
  if (!expected) return "APP_SHARED_SECRET не задан в Supabase Secrets. Добавьте его: Edge Functions → Secrets.";
  const provided = req.headers.get("x-app-secret");
  if (provided !== expected) return "Доступ запрещён: неверный X-App-Secret.";
  return null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type AvitoTextPayload = { payload?: string };

type AvitoMessageContent = {
  text?: string | AvitoTextPayload | null;
  image?: { sizes?: Record<string, string> } | null;
  item?: { title?: string; price_string?: string | null; image_url?: string; item_url?: string } | null;
  link?: { text?: string; url?: string; preview?: { title?: string; description?: string; images?: Record<string, string> } } | null;
  location?: { title?: string; text?: string } | null;
  call?: { status?: string } | null;
  voice?: { voice_id?: string } | null;
};

type AvitoMessage = {
  id: string;
  chat_id?: string;
  user_id?: number | string;
  author_id?: number | string;
  direction?: "in" | "out";
  content?: AvitoMessageContent;
  created?: number | string;
  type?: string;
  is_read?: boolean;
  read?: number | null;
};

type AvitoAvatar = { default?: string; images?: Record<string, string> };

type AvitoUser = {
  id?: number;
  name?: string;
  public_user_profile?: {
    avatar?: AvitoAvatar | null;
    user_id?: number;
  } | null;
};

type AvitoChat = {
  id: string;
  type?: string;
  chat_type?: string;
  chat_types?: string[] | string;
  users?: AvitoUser[];
  context?: {
    type?: string;
    value?: {
      id?: number;
      title?: string;
      price_string?: string | null;
      images?: { count?: number; main?: Record<string, string> } | null;
      status_id?: number;
      url?: string;
      user_id?: number;
    } | null;
  } | null;
  last_message?: AvitoMessage | null;
  unread_count?: number;
  online?: boolean;
  buyer_online?: boolean;
  created?: number | string;
  updated?: number | string;
};

type ChatMetadata = {
  buyerName: string;
  buyerAvatarUrl: string | null;
  buyerOnline: boolean;
  itemTitle: string | null;
  price: number | null;
  itemImageUrl: string | null;
  lastMessageText: string | null;
  lastMessageAt: string | null;
  unreadCount: number;
  lastMessageRead: boolean;
};

function extractText(content?: AvitoMessageContent | null): string {
  if (!content) return "";
  const t = content.text;
  if (typeof t === "string") return t;
  if (t && typeof t === "object" && typeof t.payload === "string") return t.payload;
  if (content.item?.title) return content.item.title;
  if (content.link?.text) return content.link.text;
  if (content.link?.url) return content.link.url;
  if (content.link?.preview?.title) return content.link.preview.title;
  if (content.link?.preview?.description) return content.link.preview.description;
  if (content.location?.title) return content.location.title;
  if (content.location?.text) return content.location.text;
  if (content.image) return "Фото";
  if (content.voice) return "Голосовое сообщение";
  if (content.call) return content.call.status === "missed" ? "Пропущенный звонок" : "Звонок";
  return "";
}

/** Время Авито (unix, секунды или миллисекунды) → ISO строка; null если некорректно. */
function avitoCreatedToIso(created?: number | string): string | null {
  if (created == null || created === "") return null;
  if (typeof created === "string") {
    const trimmed = created.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) return avitoCreatedToIso(Number(trimmed));
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }
  if (typeof created !== "number" || created <= 0) return null;
  const ms = created < 10_000_000_000 ? created * 1000 : created;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Числовое значение created в миллисекундах для сортировки. */
function createdSortValue(created?: number | string): number {
  if (created == null || created === "") return 0;
  if (typeof created === "string") {
    const trimmed = created.trim();
    if (/^\d+$/.test(trimmed)) {
      const value = Number(trimmed);
      return value < 10_000_000_000 ? value * 1000 : value;
    }
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  if (typeof created !== "number" || !Number.isFinite(created)) return 0;
  return created < 10_000_000_000 ? created * 1000 : created;
}

function parsePrice(priceString?: string | null): number | null {
  if (!priceString) return null;
  const digits = priceString.replace(/[^\d]/g, "");
  if (!digits) return null;
  const value = Number(digits);
  return Number.isFinite(value) ? value : null;
}

function pickAvatar(avatar?: AvitoAvatar | null): string | null {
  const images = avatar?.images;
  if (images) {
    for (const key of ["128x128", "192x192", "256x256", "96x96", "72x72", "64x64", "48x48", "36x36", "24x24"]) {
      const url = images[key];
      if (url) return url;
    }
    const first = Object.values(images).find(Boolean);
    if (first) return first;
  }
  return avatar?.default ?? null;
}

function pickItemImage(images?: { main?: Record<string, string> } | null): string | null {
  const main = images?.main;
  if (!main) return null;
  if (main["140x105"]) return main["140x105"];
  return Object.values(main).find(Boolean) ?? null;
}

type BuyerInfo = { id: number | null; name: string; avatarUrl: string | null };

function pickBuyer(chat: AvitoChat, sellerId: number): BuyerInfo {
  const users = Array.isArray(chat.users)
    ? chat.users.filter((user): user is AvitoUser => Boolean(user) && typeof user === "object")
    : [];
  const buyer = users.find((user) => Number(user.id) !== sellerId);
  const id = Number(buyer?.id);
  return {
    id: Number.isFinite(id) && id > 0 ? id : null,
    name: (buyer?.name ?? "").trim(),
    avatarUrl: pickAvatar(buyer?.public_user_profile?.avatar),
  };
}

const SYSTEM_TEXT_RE = /подписк[а-яё]*[^.!?]{0,40}api[\s-]+мессенджера/i;

/** Все участники чата + продавец: по ним отличаем системного автора. */
function chatParticipantIds(chat: AvitoChat, sellerId: number): Set<number> {
  const ids = new Set<number>([sellerId]);
  for (const user of chat.users ?? []) {
    const id = Number(user?.id);
    if (Number.isFinite(id) && id > 0) ids.add(id);
  }
  return ids;
}

/** Системное уведомление Авито: не сохраняем, не показываем в превью, не считаем unread. */
function isSystemMessage(message: AvitoMessage | null | undefined, participantIds: Set<number>): boolean {
  if (!message) return false;
  if ((message.type ?? "").toLowerCase() === "system") return true;
  if (SYSTEM_TEXT_RE.test(extractText(message.content))) return true;
  if (message.author_id != null && Number(message.author_id) === 0) return true;

  const author = Number(message.author_id);
  if (participantIds.size > 1 && Number.isFinite(author) && author > 0 && !participantIds.has(author)) {
    return true;
  }
  return false;
}

const SERVICE_CHAT_TYPES = new Set(["support", "system", "service", "notification", "bot", "help", "a2u"]);

// Не долбим ai-chat каждые 45 секунд, если он упал/не сохранил ответ.
const AI_RETRY_COOLDOWN_MS = 10 * 60_000;
// Активный диалог: покупатель писал в течение часа после последнего ответа.
const SESSION_GAP_MS = 60 * 60_000;
// Пока продавец в чате, ИИ не вмешивается.
const SELLER_ACTIVE_MS = 15 * 60_000;
const aiAttempts = new Map<string, number>();

/** Стабильная «случайная» задержка в минутах: одна и та же для сообщения. */
function stableDelayMinutes(seed: string, min: number, max: number): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  return min + (Math.abs(hash) % (max - min + 1));
}

// Авито отдаёт чаты страницами. Раньше запрашивались только первые 50,
// поэтому старые диалоги не попадали в базу и список выглядел неполным.
const CHAT_PAGE_SIZE = 50;
const MAX_CHAT_PAGES = 40;
// Полная синхронизация смотрит только свежие чаты, чтобы не дёргать Авито
// и не забивать базу старой перепиской. Открытие конкретного чата
// (body.chatId) это окно не ограничивает.
const DEFAULT_CHAT_SYNC_MAX_AGE_DAYS = 7;
// Сообщения тянем только для свежих чатов: 394 чата × запрос сообщений
// не влезают в лимит Авито и таймаут Edge Function. Остальные чаты
// получают превью из списка, а история догружается при открытии.
const MESSAGE_SYNC_LIMIT = 50;

function chatSyncMaxAgeDays(): number {
  const value = Number((Deno.env.get("SYNC_CHAT_MAX_AGE_DAYS") ?? "").trim());
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_CHAT_SYNC_MAX_AGE_DAYS;
}

/** Последняя активность чата по данным Авито (мс), null — времени нет. */
function chatActivityMs(chat: AvitoChat): number | null {
  let max = 0;
  for (const value of [chat.last_message?.created, chat.updated, chat.created]) {
    const ms = createdSortValue(value);
    if (ms > max) max = ms;
  }
  return max > 0 ? max : null;
}

/**
 * Чат, в котором наш кабинет — покупатель, а не продавец.
 * context.value.user_id — владелец объявления (продавец). Если он не совпадает
 * с нашим user id, диалог не относится к кабинету продавца и в «Чаты» не попадает.
 */
function isBuyerSideChat(chat: AvitoChat, accountId: number): boolean {
  const sellerId = Number(chat.context?.value?.user_id);
  return Number.isFinite(sellerId) && sellerId > 0 && sellerId !== accountId;
}

/** Служебный чат только по полям API, без эвристик по имени. */
function isServiceChat(chat: AvitoChat): boolean {
  const types: string[] = [];
  if (typeof chat.type === "string") types.push(chat.type);
  if (typeof chat.chat_type === "string") types.push(chat.chat_type);
  if (Array.isArray(chat.chat_types)) types.push(...chat.chat_types.map(String));
  else if (typeof chat.chat_types === "string") types.push(chat.chat_types);
  if (typeof chat.context?.type === "string") types.push(chat.context.type);
  return types.some((type) => SERVICE_CHAT_TYPES.has(type.trim().toLowerCase()));
}

/** Ответ реально ушёл: imported/sent. Черновик и ошибка ответом не считаются. */
function hasSentReply(rows: Array<{ status?: string | null }> | null | undefined): boolean {
  return (rows ?? []).some((row) => row.status !== "draft" && row.status !== "failed" && row.status !== "pending");
}

function buildMetadata(chat: AvitoChat, sellerId: number, buyer: BuyerInfo, messages: AvitoMessage[]): ChatMetadata {
  // read — время прочтения собеседником. Для ✓✓ важен только фактический
  // последний исходящий; системное/входящее последним → ✓, не ✓✓.
  const participantIds = chatParticipantIds(chat, sellerId);
  const actualLast = messages.length
    ? messages.reduce((a, b) => (createdSortValue(b.created) >= createdSortValue(a.created) ? b : a))
    : chat.last_message ?? null;
  const realMessages = messages.filter((message) => !isSystemMessage(message, participantIds));
  const realWithText = realMessages.filter((message) => extractText(message.content).trim());
  const realLast = realWithText.length
    ? realWithText.reduce((a, b) => (createdSortValue(b.created) >= createdSortValue(a.created) ? b : a))
    : chat.last_message && !isSystemMessage(chat.last_message, participantIds)
      ? chat.last_message
      : null;
  // Время последнего сообщения берём у любого реального сообщения, включая
  // фото/товар/ссылку: иначе чат с картинкой в конце выглядел старым.
  const lastForList = actualLast && !isSystemMessage(actualLast, participantIds) ? actualLast : realLast;
  // Без сообщений берём время активности чата из Авито. Иначе last_message_at
  // остаётся null, и список сортируется по updated_at — времени импорта.
  const activityMs = chatActivityMs(chat);
  const lastMessageAt = avitoCreatedToIso(lastForList?.created)
    ?? (activityMs != null ? new Date(activityMs).toISOString() : null);
  const lastMessageRead = !isSystemMessage(actualLast, participantIds)
    && actualLast?.direction === "out"
    && typeof actualLast.read === "number"
    && actualLast.read > 0;

  return {
    buyerName: buyer.name,
    buyerAvatarUrl: buyer.avatarUrl,
    buyerOnline: Boolean(chat.buyer_online ?? chat.online),
    itemTitle: chat.context?.value?.title?.trim() || null,
    price: parsePrice(chat.context?.value?.price_string),
    itemImageUrl: pickItemImage(chat.context?.value?.images),
    lastMessageText: extractText(lastForList?.content).trim() || null,
    lastMessageAt,
    unreadCount: messages.length
      ? realMessages.filter((message) => message.direction === "in" && message.is_read === false).length
      : Number(chat.unread_count ?? 0),
    lastMessageRead,
  };
}

/**
 * Имя покупателя:
 * - пусто или равно названию товара (старому/новому) → имя из API или «Покупатель»;
 * - известный fallback → имя из API или «Покупатель»;
 * - иначе это ручное переименование, не трогаем.
 */
function resolveBuyerName(
  current: string | null | undefined,
  itemTitle: string | null,
  previousItemTitle: string | null | undefined,
  apiName: string,
): string {
  const name = (current ?? "").trim();
  const fallback = apiName.trim() || "Покупатель";
  if (!name) return fallback;
  if (name === "Покупатель" || name === "Покупатель с Авито") return fallback;
  if (itemTitle && name === itemTitle) return fallback;
  if (previousItemTitle && name === previousItemTitle) return fallback;
  return name;
}

async function messageExists(supabase: SupabaseClient, chatId: string, role: string, text: string): Promise<boolean> {
  const { data } = await supabase
    .from("messages").select("id")
    .eq("chat_id", chatId)
    .eq("role", role)
    .eq("text", text)
    .limit(1);
  return Boolean(data && data.length);
}

function normalizeMessageText(value: string): string {
  return value.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

function normalizeAvitoMessageId(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const id = String(value).trim();
  return id || null;
}

async function findMessageByAvitoId(
  supabase: SupabaseClient,
  chatId: string,
  avitoMessageId: string,
): Promise<{ id: string; status: string | null; role: string | null } | null> {
  const { data } = await supabase
    .from("messages").select("id, status, role")
    .eq("chat_id", chatId)
    .eq("avito_message_id", avitoMessageId)
    .limit(1)
    .maybeSingle();
  return data ?? null;
}

/** Ищем только незавершённую строку, которую можно превратить в реальное
 *  отправленное сообщение. Это не общий text-дедуп: buyer-сообщения и
 *  обычные sent-строки сюда не попадают. */
async function findReusableOutgoing(
  supabase: SupabaseClient,
  chatId: string,
  text: string,
): Promise<{ id: string } | null> {
  const normalized = normalizeMessageText(text);
  if (!normalized) return null;
  const { data } = await supabase
    .from("messages").select("id, text, status, role")
    .eq("chat_id", chatId)
    .in("role", ["assistant", "seller"])
    .in("status", ["draft", "pending", "failed"])
    .eq("is_test", false)
    .order("created_at", { ascending: false })
    .limit(10);
  const matches = (data ?? []).filter((row) => normalizeMessageText(String(row.text ?? "")) === normalized);
  if (matches.length === 1) return { id: matches[0].id };
  const pending = matches.filter((row) => row.status === "pending");
  return pending.length === 1 ? { id: pending[0].id } : null;
}

async function findLegacySent(
  supabase: SupabaseClient,
  chatId: string,
  role: "buyer" | "seller",
  text: string,
  createdAt: string,
): Promise<{ id: string } | null> {
  const normalized = normalizeMessageText(text);
  if (!normalized) return null;
  const { data } = await supabase
    .from("messages")
    .select("id, text, created_at")
    .eq("chat_id", chatId)
    .eq("role", role)
    .eq("status", "sent")
    .eq("text", text)
    .eq("is_test", false)
    .is("avito_message_id", null)
    .order("created_at", { ascending: false })
    .limit(10);
  const at = Date.parse(createdAt) || 0;
  const matches = (data ?? []).filter((row) => {
    if (normalizeMessageText(String(row.text ?? "")) !== normalized) return false;
    const rowAt = Date.parse(String(row.created_at ?? "")) || 0;
    return at > 0 && rowAt > 0 && Math.abs(rowAt - at) <= 10 * 60_000;
  });
  return matches.length === 1 ? { id: matches[0].id } : null;
}

async function insertMessage(
  supabase: SupabaseClient,
  chatId: string,
  role: "buyer" | "seller",
  text: string,
  createdAt: string,
  avitoMessageId: string,
  createdAtFromAvito = false,
): Promise<boolean> {
  const existingById = await findMessageByAvitoId(supabase, chatId, avitoMessageId);
  if (existingById) {
    await supabase.from("messages").update({
      role: role === "buyer" ? "buyer" : "seller",
      status: "sent",
      send_error: null,
      ...(createdAtFromAvito ? { created_at: createdAt } : {}),
    }).eq("id", existingById.id);
    return false;
  }

  const legacy = await findLegacySent(supabase, chatId, role, text, createdAt);
  if (legacy) {
    await supabase.from("messages").update({
      avito_message_id: avitoMessageId,
      status: "sent",
      send_error: null,
    }).eq("id", legacy.id);
    return false;
  }

  if (role !== "buyer") {
    const reusable = await findReusableOutgoing(supabase, chatId, text);
    if (reusable) {
      await supabase.from("messages").update({
        role: "seller",
        status: "sent",
        avito_message_id: avitoMessageId,
        send_error: null,
        ...(createdAtFromAvito ? { created_at: createdAt } : {}),
      }).eq("id", reusable.id);
      return false;
    }
  }

  const { error } = await supabase.from("messages").insert({
    chat_id: chatId,
    role,
    text,
    created_at: createdAt,
    status: "sent",
    avito_message_id: avitoMessageId,
    is_test: false,
  });
  if (error) {
    if ((error as { code?: string }).code === "23505") {
      const existing = await findMessageByAvitoId(supabase, chatId, avitoMessageId);
      if (existing) {
        await supabase.from("messages").update({ status: "sent", send_error: null }).eq("id", existing.id);
      }
      return false;
    }
    console.error("[avito-sync] message insert failed", { chatId, message: error.message });
    return false;
  }
  return true;
}

/** Best-effort вызов ai-chat. Секреты и текст сообщения не логируются. */
async function callAiChat(
  chatId: string,
  message: string,
  skipBuyerInsert: boolean,
): Promise<{ ok: boolean; status: number | null }> {
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const appSecret = Deno.env.get("APP_SHARED_SECRET");
  if (!supabaseUrl || !serviceKey || !appSecret) {
    console.warn("[avito-sync] ai-chat skipped: function env is incomplete");
    return { ok: false, status: null };
  }

  try {
    console.log("[avito-sync] ai-chat POST", { chatId, skipBuyerInsert });
    const response = await fetch(`${supabaseUrl}/functions/v1/ai-chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${serviceKey}`,
        apikey: serviceKey,
        "X-App-Secret": appSecret,
      },
      body: JSON.stringify({ chatId, message, skipBuyerInsert }),
      signal: AbortSignal.timeout(25_000),
    });
    const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
    console.log("[avito-sync] ai-chat response", {
      chatId,
      status: response.status,
      sendStatus: typeof payload?.sendStatus === "string" ? payload.sendStatus : null,
      confidence: typeof payload?.confidence === "number" ? payload.confidence : null,
      sent: payload?.sent === true,
      sendError: typeof payload?.sendError === "string" ? payload.sendError.slice(0, 300) : null,
      error: typeof payload?.error === "string" ? payload.error.slice(0, 300) : null,
    });
    return { ok: response.ok, status: response.status };
  } catch (error) {
    console.warn("[avito-sync] ai-chat request failed", {
      chatId,
      error: error instanceof Error ? error.name : "unknown",
    });
    return { ok: false, status: null };
  }
}

/** GET к Авито с одним автоповтором при HTTP 429 (лимит ~25 запросов/мин на метод). */
async function avitoGet(token: string, url: string): Promise<{ ok: boolean; status: number; data: unknown }> {
  const call = () => fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  let res = await call();
  if (res.status === 429) {
    await sleep(1500);
    res = await call();
  }
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

/**
 * Все чаты кабинета: Авито отдаёт их страницами по 50.
 * cutoffMs — не импортировать чаты старше окна. Для открытия конкретного
 * чата cutoffMs = null, чтобы история догружалась полностью.
 */
async function fetchAllChats(
  token: string,
  avitoUserId: number,
  cutoffMs: number | null,
): Promise<{ chats: AvitoChat[]; skippedOld: number }> {
  const byId = new Map<string, AvitoChat>();
  let skippedOld = 0;
  for (let page = 0; page < MAX_CHAT_PAGES; page++) {
    const offset = page * CHAT_PAGE_SIZE;
    const res = await avitoGet(
      token,
      `https://api.avito.ru/messenger/v2/accounts/${avitoUserId}/chats?unread_only=false&limit=${CHAT_PAGE_SIZE}&offset=${offset}`,
    );
    if (!res.ok) {
      throw new Error(`Авито не отдало список чатов (HTTP ${res.status}, страница ${page + 1}). Проверьте ключи и тариф мессенджер-API.`);
    }
    const pageChats = ((res.data as { chats?: AvitoChat[] })?.chats ?? []);
    let added = 0;
    let pageMaxActivity = 0;
    let pageHasKnownActivity = false;
    for (const chat of pageChats) {
      const activity = chatActivityMs(chat);
      if (activity != null) {
        pageHasKnownActivity = true;
        if (activity > pageMaxActivity) pageMaxActivity = activity;
      }
      // Без времени чат не считаем старым: иначе новый диалог без меток
      // Авито молча пропадал бы из синхронизации навсегда.
      if (cutoffMs != null && activity != null && activity < cutoffMs) {
        skippedOld++;
        continue;
      }
      if (chat?.id && !byId.has(chat.id)) {
        byId.set(chat.id, chat);
        added++;
      }
    }
    console.log("[avito-sync] chats page", {
      page: page + 1,
      offset,
      received: pageChats.length,
      added,
      skippedOld,
      total: byId.size,
    });
    // API без offset вернёт те же 50 чатов — не зацикливаемся.
    if (pageChats.length < CHAT_PAGE_SIZE || added === 0) break;
    // Авито отдаёт новые чаты первыми. Если вся страница уже старше окна,
    // следующие страницы тем более не нужны — не тратим лимит запросов.
    if (cutoffMs != null && pageHasKnownActivity && pageMaxActivity < cutoffMs) break;
  }
  return {
    chats: [...byId.values()].sort((a, b) =>
      createdSortValue(b.last_message?.created ?? b.updated) - createdSortValue(a.last_message?.created ?? a.updated)
    ),
    skippedOld,
  };
}
async function getAccessToken(clientId: string, clientSecret: string): Promise<string> {
  const res = await fetch("https://api.avito.ru/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  if (!res.ok) {
    const raw = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`Авито не приняло ключи кабинета (HTTP ${res.status}). Проверьте в Supabase Secrets: AVITO_CLIENT_ID и AVITO_CLIENT_SECRET скопированы точно, без лишних пробелов.${raw ? ` Текст Авито: ${raw}` : ""}`);
  }
  const data = await res.json();
  if (!data?.access_token) throw new Error("Авито не вернуло access_token — ключи не приняты.");
  return data.access_token as string;
}

/** User id кабинета: сначала профиль ключей /core/v1/accounts/self, потом запасной секрет. */
async function resolveUserId(token: string, fallbackSecret: string): Promise<number> {
  const self = await avitoGet(token, "https://api.avito.ru/core/v1/accounts/self");
  if (self.ok && self.data) {
    const id = Number((self.data as { id?: number | string }).id);
    if (Number.isFinite(id) && id > 0) return id;
  }
  const fb = Number(fallbackSecret);
  if (Number.isFinite(fb) && fb > 0) return fb;
  throw new Error("Не удалось определить user id кабинета Авито. Функция определяет его сама через /core/v1/accounts/self; если ошибка повторяется — задайте AVITO_USER_ID в Supabase Secrets (номер профиля из личного кабинета Авито).");
}

Deno.serve(async (req: Request) => {
  // Preflight — САМОЕ ПЕРВОЕ, до проверки секрета и любых других проверок (фикс 403 из APK).
  if (req.method === "OPTIONS") return corsPreflight(req);
  const cors = resolveCors(req);
  if (!cors.ok) return cors.response;
  const corsHeaders = cors.headers;

  const denied = accessError(req);
  if (denied) return jsonResponse({ error: denied }, 401, corsHeaders);

  try {
    const body = await req.json().catch(() => ({}));
    const chatIdFilter: string | undefined = body?.chatId;
    // Ленивая догрузка истории при открытии чата не должна запускать автопилот.
    const skipAi = body?.skipAi === true;

    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const leaseOwner = crypto.randomUUID();
    const leaseType = chatIdFilter ? "chat" : "global";
    const leaseId = chatIdFilter ?? "all";
    const { data: leaseOk, error: leaseError } = await supabase.rpc("rpc_sync_lease_acquire", {
      p_resource_type: leaseType,
      p_resource_id: leaseId,
      p_owner_id: leaseOwner,
      p_ttl_seconds: chatIdFilter ? 90 : 240,
    });
    if (leaseError) {
      console.warn("[avito-sync] lease unavailable, continuing without lock", { message: leaseError.message });
    } else if (leaseOk !== true) {
      return jsonResponse({ error: "Синхронизация уже выполняется. Повторите через несколько секунд.", busy: true }, 409, corsHeaders);
    }

    try {
    const clientId = (Deno.env.get("AVITO_CLIENT_ID") ?? "").trim();
    const clientSecret = (Deno.env.get("AVITO_CLIENT_SECRET") ?? "").trim();
    const fallbackUserId = (Deno.env.get("AVITO_USER_ID") ?? "").trim();

    if (!clientId || !clientSecret) {
      return jsonResponse({ error: "Секреты Авито не заданы: добавьте AVITO_CLIENT_ID и AVITO_CLIENT_SECRET в Supabase Secrets." }, 400, corsHeaders);
    }

    const token = await getAccessToken(clientId, clientSecret);
    const avitoUserId = await resolveUserId(token, fallbackUserId);

    const { data: settingsRow, error: settingsError } = await supabase
      .from("settings").select("autopilot_enabled").eq("id", 1).maybeSingle();
    const autopilotEnabled = !settingsError && settingsRow?.autopilot_enabled === true;

    const ignoredIds = new Set<string>();
    const { data: ignoredRows, error: ignoredError } = await supabase
      .from("ignored_chats").select("avito_chat_id");
    if (ignoredError) {
      console.warn("[avito-sync] ignored_chats unavailable", { message: ignoredError.message });
    } else {
      for (const row of ignoredRows ?? []) {
        if (typeof row.avito_chat_id === "string" && row.avito_chat_id) ignoredIds.add(row.avito_chat_id);
      }
    }

    let chats: AvitoChat[] = [];
    let skippedOldChats = 0;
    if (chatIdFilter) {
      // Точечная догрузка истории: окно 7 дней не применяем.
      const res = await avitoGet(token, `https://api.avito.ru/messenger/v2/accounts/${avitoUserId}/chats/${encodeURIComponent(chatIdFilter)}`);
      chats = res.ok && res.data ? [res.data as AvitoChat] : [{ id: chatIdFilter }];
    } else {
      const fetched = await fetchAllChats(token, avitoUserId, Date.now() - chatSyncMaxAgeDays() * 86400000);
      chats = fetched.chats;
      skippedOldChats = fetched.skippedOld;
    }

    console.log("[avito-sync] start", {
      chats: chats.length,
      syncMaxAgeDays: chatIdFilter ? null : chatSyncMaxAgeDays(),
      skippedOldChats,
      autopilotEnabled,
      settingsOk: !settingsError,
      chatFilter: chatIdFilter ?? null,
    });

    let importedChats = 0;
    let importedMessages = 0;
    let skippedNoId = 0;
    let skippedServiceChats = 0;
    let skippedBuyerChats = 0;
    let skippedIgnoredChats = 0;
    let aiReplies = 0;
    let aiErrors = 0;

    for (const [chatIndex, chat] of chats.entries()) {
      if (ignoredIds.has(chat.id)) {
        skippedIgnoredChats++;
        console.log("[avito-sync] ignored chat skipped", { avitoChatId: chat.id });
        continue;
      }

      if (isServiceChat(chat)) {
        skippedServiceChats++;
        console.log("[avito-sync] service chat skipped", {
          avitoChatId: chat.id,
          chatType: chat.type ?? null,
        });
        continue;
      }

      if (isBuyerSideChat(chat, avitoUserId)) {
        skippedBuyerChats++;
        console.log("[avito-sync] buyer-side chat skipped", {
          avitoChatId: chat.id,
          itemSellerId: chat.context?.value?.user_id ?? null,
          accountId: avitoUserId,
        });
        continue;
      }

      const avitoChatId = chat.id;
      const buyer = pickBuyer(chat, avitoUserId);
      const initialMetadata = buildMetadata(chat, avitoUserId, buyer, []);

      const { data: foundChat } = await supabase
        .from("chats")
        .select("id, buyer_name, item_title, status, deleted_at, ai_handled_at, seller_active_at")
        .eq("avito_chat_id", avitoChatId)
        .maybeSingle();

      let localChat = foundChat;
      if (!localChat) {
        const { data: created, error } = await supabase
          .from("chats")
          .insert({
            avito_chat_id: avitoChatId,
            buyer_name: initialMetadata.buyerName || "Покупатель",
            item_title: initialMetadata.itemTitle,
            price: initialMetadata.price,
            item_image_url: initialMetadata.itemImageUrl,
            buyer_avatar_url: initialMetadata.buyerAvatarUrl,
            last_message_text: initialMetadata.lastMessageText,
            last_message_at: initialMetadata.lastMessageAt,
            unread_count: initialMetadata.unreadCount,
            buyer_online: initialMetadata.buyerOnline,
            last_message_read: initialMetadata.lastMessageRead,
          })
          .select("id, buyer_name, item_title, status, deleted_at, ai_handled_at, seller_active_at")
          .maybeSingle();
        if (error) throw new Error(error.message);
        localChat = created;
        importedChats++;
      }
      if (!localChat) continue;
      const chatRow = localChat;

      const shouldSyncMessages = chatIndex < MESSAGE_SYNC_LIMIT;
      const msgRes = shouldSyncMessages
        ? await avitoGet(
          token,
          `https://api.avito.ru/messenger/v3/accounts/${avitoUserId}/chats/${encodeURIComponent(avitoChatId)}/messages/?limit=50`,
        )
        : { ok: false, status: 0, data: null };

      const messages: AvitoMessage[] = msgRes.ok
        ? ((msgRes.data as { messages?: AvitoMessage[] })?.messages ?? [])
        : [];
      const messagesAvailable = msgRes.ok;
      const metadata = buildMetadata(chat, avitoUserId, buyer, messages);
      const participantIds = chatParticipantIds(chat, avitoUserId);
      const realMessages = messages.filter((message) => !isSystemMessage(message, participantIds));
      const realWithText = realMessages.filter((message) => extractText(message.content).trim());
      const realLastMsg = realWithText.length
        ? realWithText.reduce((a, b) => (createdSortValue(b.created) >= createdSortValue(a.created) ? b : a))
        : chat.last_message && !isSystemMessage(chat.last_message, participantIds)
          ? chat.last_message
          : null;

      // Покупатель написал в чат из корзины — возвращаем его в список.
      const deletedAtMs = foundChat?.deleted_at ? Date.parse(foundChat.deleted_at) : 0;
      const restoreFromTrash = Boolean(
        foundChat?.deleted_at
        && realLastMsg?.direction === "in"
        && createdSortValue(realLastMsg.created) > deletedAtMs,
      );

      // «Требует ответа»: последнее входящее без отправленного ответа.
      // Черновик/ошибка — это не ответ: бейдж сохраняем, ai-chat не дублируем.
      let needsAttention: boolean | null = null;
      let hasAnyAnswer = false;
      let hasSentAnswer = false;
      if (realLastMsg?.direction === "out") {
        needsAttention = false;
      } else if (realLastMsg?.direction === "in") {
        const lastAt = avitoCreatedToIso(realLastMsg.created);
        if (lastAt) {
          const { data: answered } = await supabase
            .from("messages").select("id, status")
            .eq("chat_id", chatRow.id)
            .in("role", ["assistant", "seller"])
            .gt("created_at", lastAt)
            .limit(20);
          hasAnyAnswer = Boolean(answered?.length);
          hasSentAnswer = hasSentReply(answered);
          needsAttention = !hasSentAnswer;
        } else {
          const lastText = extractText(realLastMsg.content).trim();
          const { data: lastBuyerRow } = await supabase
            .from("messages").select("created_at")
            .eq("chat_id", chatRow.id)
            .eq("role", "buyer")
            .eq("text", lastText)
            .order("created_at", { ascending: false })
            .limit(1);
          const buyerAt = lastBuyerRow?.[0]?.created_at;
          if (buyerAt) {
            const { data: answered } = await supabase
              .from("messages").select("id, status")
              .eq("chat_id", chatRow.id)
              .in("role", ["assistant", "seller"])
              .gt("created_at", buyerAt)
              .limit(20);
            hasAnyAnswer = Boolean(answered?.length);
            hasSentAnswer = hasSentReply(answered);
            needsAttention = !hasSentAnswer;
          } else {
            needsAttention = true;
          }
        }
      }

      if (realLastMsg?.direction === "out" || hasSentAnswer) {
        await supabase.from("messages").delete().eq("chat_id", chatRow.id).eq("status", "draft");
      }

      const actualLast = messages.length
        ? messages.reduce((a, b) => (createdSortValue(b.created) >= createdSortValue(a.created) ? b : a))
        : chat.last_message ?? null;
      const actualLastIsSystem = isSystemMessage(actualLast, participantIds);
      const candidateText = realLastMsg?.direction === "in" ? extractText(realLastMsg.content).trim() : "";
      const candidateExistedBefore = candidateText
        ? await messageExists(supabase, chatRow.id, "buyer", candidateText)
        : false;
      const realLastAt = avitoCreatedToIso(realLastMsg?.created);
      const lastBuyerAt = realLastAt ? new Date(realLastAt).getTime() : 0;
      const aiHandledAt = chatRow.ai_handled_at ? new Date(chatRow.ai_handled_at).getTime() : 0;
      const alreadyHandled = Boolean(aiHandledAt && lastBuyerAt && aiHandledAt >= lastBuyerAt);

      const { data: lastAnswer } = await supabase
        .from("messages")
        .select("role, created_at")
        .eq("chat_id", chatRow.id)
        .in("role", ["assistant", "seller"])
        .eq("status", "sent")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      const lastSentAt = lastAnswer?.created_at ? new Date(lastAnswer.created_at).getTime() : 0;
      const lastAnswerAt = Math.max(lastSentAt, aiHandledAt);
      const lastAnswerRole = aiHandledAt > lastSentAt ? "assistant" : (lastAnswer?.role ?? null);
      const newChat = !foundChat;
      const sessionActive = Boolean(lastAnswerAt && lastBuyerAt && lastBuyerAt - lastAnswerAt < SESSION_GAP_MS);
      const firstAfterPause = !newChat && (!lastAnswerAt || (lastBuyerAt > 0 && lastBuyerAt - lastAnswerAt >= SESSION_GAP_MS));
      const delayKind = newChat ? "new" : sessionActive && lastAnswerRole !== "seller" ? "active" : "first";
      const delayMin = newChat
        ? stableDelayMinutes(`${chatRow.id}:${realLastAt}:new`, 2, 5)
        : sessionActive && lastAnswerRole !== "seller"
          ? stableDelayMinutes(`${chatRow.id}:${realLastAt}:active`, 1, 3)
          : stableDelayMinutes(`${chatRow.id}:${realLastAt}:${delayKind}`, 20, 30);
      const replyAfter = lastBuyerAt > 0 ? lastBuyerAt + delayMin * 60_000 : 0;
      const withinSellerWindow = lastBuyerAt > 0 && Date.now() < replyAfter;
      const sellerActiveAt = chatRow.seller_active_at ? new Date(chatRow.seller_active_at).getTime() : 0;
      const sellerActive = Boolean(sellerActiveAt && Date.now() - sellerActiveAt < SELLER_ACTIVE_MS);
      const lastAttemptAt = aiAttempts.get(chatRow.id) ?? 0;
      const withinCooldown = candidateExistedBefore
        && lastAttemptAt > (realLastAt ? new Date(realLastAt).getTime() : 0)
        && Date.now() - lastAttemptAt < AI_RETRY_COOLDOWN_MS;

      let aiSkipReason: string | null = null;
      let aiCandidate = false;
      if (skipAi) aiSkipReason = "manual_message_sync";
      else if (!autopilotEnabled) aiSkipReason = "autopilot_disabled";
      else if (!shouldSyncMessages) aiSkipReason = "messages_not_loaded";
      else if (!realLastMsg) aiSkipReason = "no_real_last_message";
      else if (realLastMsg.direction !== "in") aiSkipReason = `last_message_${realLastMsg.direction ?? "unknown"}`;
      else if (hasSentAnswer) aiSkipReason = "already_answered";
      else if (hasAnyAnswer) aiSkipReason = "draft_waiting_seller";
      else if (alreadyHandled) aiSkipReason = "already_handled";
      else if (sellerActive) aiSkipReason = "seller_active";
      else if (withinSellerWindow) aiSkipReason = "seller_window";
      else if (inQuietHours()) aiSkipReason = "quiet_hours";
      else if (!candidateText) aiSkipReason = "empty_message_text";
      else if (chatRow.status === "closed") aiSkipReason = "chat_closed";
      else if (withinCooldown) aiSkipReason = "ai_cooldown";
      else aiCandidate = true;

      // Логируем входящие и системные последними — именно там решается автопилот.
      if (realLastMsg?.direction === "in" || actualLastIsSystem) {
        console.log(`[avito-sync] ai-chat ${aiCandidate ? "call" : "skip"}`, {
          localChatId: chatRow.id,
          avitoChatId,
          autopilotEnabled,
          chatStatus: chatRow.status,
          actualLastType: actualLast?.type ?? null,
          actualLastDirection: actualLast?.direction ?? null,
          actualLastIsSystem,
          realLastType: realLastMsg?.type ?? null,
          realLastDirection: realLastMsg?.direction ?? null,
          realLastAt,
          needsAttention,
          hasAnyAnswer,
          hasSentAnswer,
          candidateExistedBefore,
          cooldown: withinCooldown,
          alreadyHandled,
          withinSellerWindow,
          newChat,
          sessionActive,
          firstAfterPause,
          lastAnswerRole,
          delayMin,
          replyAfter: replyAfter ? new Date(replyAfter).toISOString() : null,
          sellerActive,
          reason: aiSkipReason,
        });
      }

      const orderedMessages = [...realMessages].sort(
        (a, b) => createdSortValue(a.created) - createdSortValue(b.created),
      );
      // API Авито отдаёт новые сообщения первыми. Если время не пришло,
      // разворачиваем, чтобы в базе и в чате порядок был от старых к новым.
      if (new Set(realMessages.map((message) => createdSortValue(message.created))).size <= 1) {
        orderedMessages.reverse();
      }
      for (const message of orderedMessages) {
        const text = extractText(message.content).trim();
        if (!text) continue;
        const avitoMessageId = normalizeAvitoMessageId(message.id);
        if (!avitoMessageId) {
          skippedNoId++;
          console.warn("[avito-sync] message without id skipped", {
            chatId: chatRow.id,
            direction: message.direction ?? null,
            created: message.created ?? null,
            type: message.type ?? null,
          });
          continue;
        }
        const role = message.direction === "out" ? "seller" : "buyer";
        const avitoAt = avitoCreatedToIso(message.created);
        const createdAt = avitoAt ?? new Date().toISOString();
        if (await insertMessage(supabase, chatRow.id, role, text, createdAt, avitoMessageId, Boolean(avitoAt))) importedMessages++;
      }

      const buyerName = resolveBuyerName(
        chatRow.buyer_name,
        metadata.itemTitle,
        chatRow.item_title,
        metadata.buyerName,
      );

      await supabase.from("chats").update({
        buyer_name: buyerName,
        item_title: metadata.itemTitle,
        price: metadata.price,
        item_image_url: metadata.itemImageUrl,
        buyer_avatar_url: metadata.buyerAvatarUrl,
        buyer_online: metadata.buyerOnline,
        updated_at: new Date().toISOString(),
        ...(restoreFromTrash ? { deleted_at: null, deleted_reason: null } : {}),
        // При сбое messages не обнуляем превью, счётчик и статус прочтения.
        ...(messagesAvailable || chat.last_message ? {
          last_message_text: metadata.lastMessageText,
          last_message_at: metadata.lastMessageAt,
          unread_count: metadata.unreadCount,
          last_message_read: metadata.lastMessageRead,
        } : metadata.lastMessageAt ? {
          // Сообщения не загружались, но время активности Авито известно.
          last_message_at: metadata.lastMessageAt,
        } : {}),
        ...(needsAttention !== null ? { needs_attention: needsAttention } : {}),
      }).eq("id", chatRow.id);

      if (aiCandidate && realLastMsg) {
        const avitoAt = avitoCreatedToIso(realLastMsg.created);
        const createdAt = avitoAt ?? new Date().toISOString();
        const avitoMessageId = normalizeAvitoMessageId(realLastMsg.id);
        if (!avitoMessageId) {
          skippedNoId++;
          console.warn("[avito-sync] candidate message without id skipped", {
            chatId: chatRow.id,
            created: realLastMsg.created ?? null,
            type: realLastMsg.type ?? null,
          });
        } else {
          // Входящее уже в базе до вызова ai-chat: он не должен вставлять его повторно.
          const inserted = await insertMessage(supabase, chatRow.id, "buyer", candidateText, createdAt, avitoMessageId, Boolean(avitoAt));
          if (inserted) importedMessages++;
        }
        aiAttempts.set(chatRow.id, Date.now());
        const result = await callAiChat(chatRow.id, candidateText, true);
        if (result.ok) aiReplies++;
        else aiErrors++;
      }
    }

    return jsonResponse({
      importedChats,
      importedMessages,
      skippedMessagesNoId: skippedNoId,
      skippedServiceChats,
      skippedBuyerChats,
      skippedIgnoredChats,
      skippedOldChats,
      aiReplies,
      aiErrors,
    }, 200, corsHeaders);
    } finally {
      if (!leaseError && leaseOk === true) {
        try {
          await supabase.rpc("rpc_sync_lease_release", {
            p_resource_type: leaseType,
            p_resource_id: leaseId,
            p_owner_id: leaseOwner,
          });
        } catch (releaseError) {
          console.warn("[avito-sync] lease release failed", {
            message: releaseError instanceof Error ? releaseError.message : String(releaseError),
          });
        }
      }
    }
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500, corsHeaders);
  }
});

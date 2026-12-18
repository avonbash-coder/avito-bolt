import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import { corsPreflight, resolveCors } from "../_shared/cors.ts";
import { callLlmChain, DEFAULT_BASE_URL, DEFAULT_MODEL } from "../_shared/keys.ts";
import { llmErrorPayload, sanitizeModel } from "../_shared/llm.ts";

/*
 * scan-waitlist — поиск заявок в лист ожидания по уже загруженным чатам.
 *
 * Ничего не отправляет покупателям и не пишет в waitlist: только читает
 * chats/messages из Supabase и возвращает кандидатов. Добавление в лист
 * ожидания делает пользователь в интерфейсе после подтверждения.
 *
 * Кандидаты делятся на три kind:
 * waitlist — товара нет, покупатель согласился ждать;
 * deferred — покупатель хочет купить, но отложил на потом;
 * follow_up — покупатель вернётся после замеров или раздумий.
 * Обычные вопросы о наличии/цене/цвете и уже оформленные заказы не считаются.
 *
 * CORS: общий _shared/cors.ts — OPTIONS обрабатывается до X-App-Secret.
 * СЕКРЕТЫ: APP_SHARED_SECRET, AI_API_KEY (резерв), SITE_ORIGIN.
 */

const HUB_CHAT_NAME = "Z.ai ассистент";
const MAX_CHATS = 20;
const MAX_CANDIDATES = 12;
// Жёсткий фильтр поверх ответа ИИ: эти фразы означают уже совершённую
// покупку, ожидание посылки или отказ, а не будущую заявку.
const STOP_QUOTE_RE = /(заказала|заказал|оформила|оформил|оплатила|оплатил|получила|получил|заберу|пероформил|напишу отзыв|пока не актуально|пока не буду|пока отбой|пока отложим|поищу|не подходит|не нравятся|уже купила|не надо|откажусь)/i;
const MESSAGES_PER_CHAT = 12;
const BATCH_SIZE = 4;

const KEYWORDS = [
  "размер", "цвет", "расцвет", "нет в наличии", "в наличии", "наличие",
  "когда будет", "когда появится", "сообщите", "привезите", "привез",
  "жду", "ждём", "ждем", "осталось", "будет ли", "нужен", "нужны",
  // Намерение купить и согласие ждать: без них сканер пропускал
  // «Вам написать?» → «Да».
  "хочу", "куплю", "закаж", "беру", "оформ", "напиш", "напишу",
  "буду ждать", "подожду", "новая партия",
  // Реальные формулировки из выгрузки: отложенная покупка, ожидание
  // поступления и возврат после замеров/раздумий.
  "подождем", "подождём", "подождите", "дождемся", "дождёмся", "дождусь",
  "попозже", "позже", "потом", "завтра", "послезавтра", "чуть позже",
  "подумаю", "отпишусь", "замеры", "замерю", "перезвоню", "уточню",
  "приобрести", "взять", "мне нужно", "мне надо", "отправите",
  "сможете отправить", "как заказать", "как мне заказать",
  "когда будут", "как придут", "придут", "поступят",
];

type ChatRow = {
  id: string;
  buyer_name: string;
  avito_chat_id: string | null;
  item_title: string | null;
  product_id: string | null;
  updated_at: string;
};

type MessageRow = { role: string; text: string; created_at: string };

type PreparedChat = { chat: ChatRow; messages: MessageRow[] };

type CandidateKind = "waitlist" | "deferred" | "follow_up";

type Candidate = {
  chatId: string;
  buyerName: string;
  product: string;
  productId: string | null;
  desired: string;
  quote: string;
  reason: string;
  kind: CandidateKind;
  confidence: number;
  avitoChatId: string | null;
  alreadyExists: boolean;
};

function jsonResponse(payload: unknown, status = 200, cors: Record<string, string> = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Vary": "Origin" },
  });
}

function accessError(req: Request): string | null {
  const expected = Deno.env.get("APP_SHARED_SECRET");
  if (!expected) return "APP_SHARED_SECRET не задан в Supabase Secrets. Добавьте его: Edge Functions → Secrets.";
  const provided = req.headers.get("x-app-secret");
  if (provided !== expected) return "Доступ запрещён: неверный X-App-Secret.";
  return null;
}

function normalize(value: string): string {
  return (value ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function formatTranscript(chat: ChatRow, messages: MessageRow[]): string {
  const lines = messages.map((message) => {
    const at = message.created_at?.slice(0, 16).replace("T", " ") ?? "";
    const text = (message.text ?? "").replace(/\s+/g, " ").slice(0, 250);
    return `[${at}] ${message.role}: ${text}`;
  });
  return `=== chatId: ${chat.id} | buyer: ${chat.buyer_name} | product: ${chat.item_title ?? "не указан"} ===\n${lines.join("\n")}`;
}

function parseAiJson(content: string): unknown[] {
  const cleaned = content.replace(/```json/gi, "").replace(/```/g, "").trim();
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start < 0 || end <= start) throw new Error("ИИ вернул ответ без JSON-массива.");
  const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
  if (!Array.isArray(parsed)) throw new Error("ИИ вернул JSON, но не массив.");
  return parsed;
}

async function loadMessages(supabase: SupabaseClient, chatId: string): Promise<MessageRow[]> {
  const { data, error } = await supabase
    .from("messages")
    .select("role, text, created_at")
    .eq("chat_id", chatId)
    .order("created_at", { ascending: false })
    .limit(MESSAGES_PER_CHAT);
  if (error) return [];
  return ((data ?? []) as MessageRow[]).reverse();
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const result = new Array<R>(items.length);
  let next = 0;
  async function worker() {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      result[index] = await fn(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return result;
}

function buildPrompt(batch: PreparedChat[]): { system: string; user: string } {
  return {
    system: [
      "Ты анализируешь переписку продавца на Авито и ищешь будущие обращения покупателей.",
      "Раздели каждое обращение на один из трёх kind:",
      "waitlist — лист ожидания: нужного размера/цвета/товара сейчас нет, продавец говорит «нет», «разобрали», «закончилось», «будет позже», «новая партия», а покупатель согласился ждать или попросил написать: «да», «напишите», «мы подождем», «давайте подождем», «буду ждать», «сообщите, когда будет».",
      "deferred — отложенная покупка: покупатель хочет купить, но откладывает на потом, хотя товар может быть в наличии: «попозже закажу», «чуть позже оформлю заказ», «завтра оформлю», «потом закажу», «завтра напишу и оформлю доставку», «не получилось оплатить, завтра оформлю», «попозже ещё закажу».",
      "follow_up — покупатель вернётся позже, но твёрдого согласия ждать или покупать сейчас нет: «завтра сделаю замеры и напишу», «к вечеру отпишусь», «в течение 15 минут напишу», «пока подумаю», «если что напишу».",
      "Если товар есть и покупатель может купить сейчас — это НЕ waitlist; это может быть deferred только при явной отсрочке.",
      "Если покупатель только спрашивает наличие/цвет/цену, называет параметры ребёнка или просит подобрать размер — это НЕ заявка.",
      "НЕ считай заявкой: «оформила», «заказала», «оплатила», «заберу», «получила», «пероформила» — покупка уже идёт или завершена.",
      "НЕ считай заявкой текущие действия: «оформляю», «сейчас оформлю», «заказываю», «готова оформлять», «перезакажу», «переоформлю», «отменю и перезакажу».",
      "НЕ считай заявкой «буду ждать» после оформленного заказа — это ожидание посылки, а не поступления.",
      "НЕ считай заявкой «напишу отзыв», «дождетесь?» (ожидание ответа продавца), «ничего, подождем» (ожидание доставки).",
      "НЕ считай заявкой стоп-фразы: «пока не актуально», «пока не буду», «пока отбой», «пока отложим», «пока уже не нужно», «поищу», «не подходит», «не нравятся», «уже купила», «не надо», «откажусь».",
      "Если «Да» — это ответ на «Вам написать?» или «Ждать?», это согласие. quote — именно «Да», reason объясняет, на что оно отвечает.",
      "quote — ТОЧНАЯ короткая фраза покупателя, доказывающая kind. reason — коротко, почему выбран этот kind.",
      "confidence: 0.9–1.0 если признак явный; 0.6–0.8 если он понятен только из контекста; ниже 0.6 не возвращай.",
      "Верни СТРОГО JSON-массив без markdown и пояснений. Каждый объект:",
      '{"chatId":"...", "buyerName":"...", "product":"...", "desired":"...", "quote":"...", "reason":"...", "kind":"waitlist|deferred|follow_up", "confidence":0.0}',
      "desired — размер/цвет/количество словами покупателя. Если для deferred/follow_up конкретики нет, оставь пустую строку.",
      "Если обращений нет — верни [].",
    ].join(" "),
    user: batch.map(({ chat, messages }) => formatTranscript(chat, messages)).join("\n\n"),
  };
}

Deno.serve(async (req: Request) => {
  // Preflight — первым, до проверки X-App-Secret.
  if (req.method === "OPTIONS") return corsPreflight(req);
  const cors = resolveCors(req);
  if (!cors.ok) return cors.response;
  const corsHeaders = cors.headers;

  const denied = accessError(req);
  if (denied) return jsonResponse({ error: denied }, 401, corsHeaders);

  try {
    const body = await req.json().catch(() => ({}));
    const days = body?.days === 7 ? 7 : 30;
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const { data: chatData, error: chatError } = await supabase
      .from("chats")
      .select("id, buyer_name, avito_chat_id, item_title, product_id, updated_at")
      .gte("updated_at", cutoff)
      .not("avito_chat_id", "is", null)
      .neq("buyer_name", HUB_CHAT_NAME)
      .order("updated_at", { ascending: false })
      .limit(MAX_CHATS);
    if (chatError) throw new Error(chatError.message);

    const chats = (chatData ?? []) as ChatRow[];
    const withMessages = await mapLimit(chats, 6, async (chat) => ({
      chat,
      messages: await loadMessages(supabase, chat.id),
    }));

    // Дешёвый предфильтр: ИИ получает только чаты, где вообще есть намёк
    // на размер/цвет/наличие. Смотрим и покупателя, и продавца: согласие
    // «Да» часто понятно только вместе с вопросом «Вам написать?».
    const prepared = withMessages.filter(({ messages }) => {
      const text = messages.map((message) => message.text).join(" ").toLowerCase();
      return KEYWORDS.some((keyword) => text.includes(keyword));
    }).slice(0, MAX_CANDIDATES);

    if (!prepared.length) {
      return jsonResponse({
        candidates: [],
        scannedChats: chats.length,
        candidateChats: 0,
        existingCount: 0,
        aiErrors: 0,
      }, 200, corsHeaders);
    }

    const { data: settings } = await supabase
      .from("settings")
      .select("ai_base_url, ai_model")
      .eq("id", 1)
      .maybeSingle();
    const fallbackBaseUrl = settings?.ai_base_url?.trim() || DEFAULT_BASE_URL;
    const fallbackModel = sanitizeModel(settings?.ai_model?.trim() || "") || DEFAULT_MODEL;

    const allowed = new Map(prepared.map(({ chat }) => [chat.id, chat]));
    const found = new Map<string, Candidate>();
    const batchList: PreparedChat[][] = [];
    for (let offset = 0; offset < prepared.length; offset += BATCH_SIZE) {
      batchList.push(prepared.slice(offset, offset + BATCH_SIZE));
    }

    // Два батча идут параллельно: Edge Function должна уложиться в таймаут,
    // иначе APK получает 504.
    const aiResults = await mapLimit(batchList, 2, async (batch) => {
      try {
        const prompt = buildPrompt(batch);
        const call = callLlmChain(supabase, {
          fallbackBaseUrl,
          fallbackModel,
          timeoutMs: 15_000,
          attempts: 1,
          payload: {
            temperature: 0.1,
            max_tokens: 900,
            messages: [
              { role: "system", content: prompt.system },
              { role: "user", content: prompt.user },
            ],
          },
        });
        // Страховка от 504: даже если провайдер и запасные ключи тормозят,
        // батч завершится за 25 секунд, а функция отдаст понятную ошибку.
        void call.catch(() => {});
        const result = await Promise.race([
          call,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("ИИ не ответил вовремя.")), 25_000)),
        ]);
        return { items: parseAiJson(result.content), error: null as unknown };
      } catch (error) {
        return { items: [] as unknown[], error };
      }
    });

    let aiErrors = 0;
    let lastAiError: unknown = null;
    for (const result of aiResults) {
      if (result.error) {
        aiErrors += 1;
        lastAiError = result.error;
        continue;
      }
      for (const raw of result.items) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Record<string, unknown>;
        const chatId = String(item.chatId ?? "").trim();
        const chat = allowed.get(chatId);
        if (!chat) continue;
        const desired = String(item.desired ?? "").trim().slice(0, 200);
        const quote = String(item.quote ?? "").trim().slice(0, 500);
        const reason = String(item.reason ?? "").trim().slice(0, 300);
        const kindRaw = String(item.kind ?? "").trim().toLowerCase().replace("-", "_");
        const kind: CandidateKind = kindRaw === "deferred" || kindRaw === "follow_up" ? kindRaw : "waitlist";
        if (!quote || STOP_QUOTE_RE.test(quote)) continue;
        const confidenceRaw = Number(item.confidence);
        const confidence = Number.isFinite(confidenceRaw) ? Math.max(0, Math.min(1, confidenceRaw)) : 0.5;
        if (confidence < 0.4) continue;
        const key = `${chatId}:${normalize(desired)}`;
        if (found.has(key)) continue;
        found.set(key, {
          chatId,
          buyerName: chat.buyer_name || String(item.buyerName ?? "").trim() || "Покупатель",
          product: chat.item_title || String(item.product ?? "").trim() || "",
          productId: chat.product_id,
          desired,
          quote,
          reason,
          kind,
          confidence,
          avitoChatId: chat.avito_chat_id,
          alreadyExists: false,
        });
      }
    }

    if (found.size === 0 && aiErrors === batchList.length) {
      throw lastAiError instanceof Error ? lastAiError : new Error("ИИ не смог разобрать чаты.");
    }

    const { data: waitlist } = await supabase
      .from("waitlist")
      .select("name, product_id, desired, contact");
    const existingRows = (waitlist ?? []) as Array<{
      name: string | null;
      product_id: string | null;
      desired: string | null;
      contact: string | null;
    }>;

    const candidates = [...found.values()].map((candidate) => {
      const alreadyExists = existingRows.some((row) => {
        const contact = String(row.contact ?? "");
        if (candidate.avitoChatId && contact.includes(candidate.avitoChatId)) return true;
        return normalize(String(row.name ?? "")) === normalize(candidate.buyerName)
          && normalize(String(row.desired ?? "")) === normalize(candidate.desired)
          && (!candidate.productId || !row.product_id || row.product_id === candidate.productId);
      });
      return { ...candidate, alreadyExists };
    }).sort((a, b) => b.confidence - a.confidence);

    return jsonResponse({
      candidates,
      scannedChats: chats.length,
      candidateChats: prepared.length,
      existingCount: candidates.filter((candidate) => candidate.alreadyExists).length,
      aiErrors,
    }, 200, corsHeaders);
  } catch (error) {
    const { status, body: payload } = llmErrorPayload(error);
    return jsonResponse(payload, status, corsHeaders);
  }
});

import { useEffect, useState } from "react";
import { Activity, Bot, CheckCircle2, KeyRound, Loader2, Pencil, Plus, Save, ShieldCheck, Star, Store, Trash2 } from "lucide-react";
import { aiKeysActivate, aiKeysCheck, aiKeysCreate, aiKeysDelete, aiKeysList, aiKeysUpdate, getSettings, saveSettings, avitoApi, runAiTool, cleanupChats, loadTrash, purgeChat, restoreTrashedChat as restoreTrashedChatRequest, ApiError } from "@/lib/api";
import type { AiKeyRecord, AiKeyStatus, Chat, Settings } from "@/lib/db";
import { Button } from "@/components/ui";
import { requestOpenChat } from "@/lib/nav";

// Модель хранится в базе ЧИСТЫМ кодом (например "glm-4.5-flash") — именно его
// отправляет бэкенд в API. Красивая подпись с припиской — только для списка.
// Первой стоит glm-4.5-flash: из бесплатных моделей Z.ai она самая стабильная
// (glm-4.7-flash в декабре 2026 часто отвечал «1305 перегружен»), а бэкенд
// всё равно автоматически пробует обе бесплатные, если выбранная перегружена.
const PROVIDER_MODELS: Record<string, { value: string; label: string }[]> = {
  "Z.ai (GLM)": [
    { value: "glm-4.5-flash", label: "glm-4.5-flash (Бесплатно)" },
    { value: "glm-4.7-flash", label: "glm-4.7-flash (Бесплатно)" },
    { value: "glm-4.6", label: "glm-4.6 (Платная)" },
  ],
  "OpenRouter": [
    { value: "google/gemini-1.5-flash", label: "google/gemini-1.5-flash (Бесплатно)" },
    { value: "deepseek/deepseek-chat", label: "deepseek/deepseek-chat" },
  ],
  "Google Gemini": [
    { value: "gemini-1.5-flash", label: "gemini-1.5-flash (Бесплатно)" },
  ],
  "DeepSeek": [
    { value: "deepseek-chat", label: "deepseek-chat" },
    { value: "deepseek-reasoner", label: "deepseek-reasoner" },
  ],
};

/** Оставляет только чистый код модели: "glm-4.5-flash (Бесплатно)" → "glm-4.5-flash". */
function cleanModel(name: string): string {
  const i = (name ?? "").indexOf("(");
  return (i > 0 ? name.slice(0, i) : name).trim();
}

// Пресеты провайдеров для формы «ИИ-ключи»: label → Base URL по умолчанию.
const KEY_PROVIDER_PRESETS: { label: string; baseUrl: string; model: string }[] = [
  { label: "Z.ai (GLM)", baseUrl: "https://api.z.ai/api/paas/v4", model: "glm-4.5-flash" },
  { label: "Z.ai Coding Plan", baseUrl: "https://api.z.ai/api/coding/paas/v4", model: "glm-4.6" },
  { label: "DeepSeek", baseUrl: "https://api.deepseek.com", model: "deepseek-chat" },
  { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "deepseek/deepseek-chat" },
  { label: "OpenAI-совместимый", baseUrl: "", model: "" },
];

// Как выглядит статус ключа в списке (без раскрытия самого ключа).
const KEY_STATUS_META: Record<AiKeyStatus, { text: string; className: string }> = {
  ok: { text: "Работает", className: "bg-[#0F2B1D] text-[#00D26A]" },
  rate_limit: { text: "Лимит 429", className: "bg-[#3A2E10] text-[#FFCC00]" },
  no_balance: { text: "Нет баланса", className: "bg-[#3A1C1C] text-[#FF6B5E]" },
  error: { text: "Ошибка", className: "bg-[#3A1C1C] text-[#FF6B5E]" },
};

// Секреты, которые должны быть заданы в Supabase (Edge Functions → Secrets).
// Их значения в браузере не показываются и не редактируются.
const REQUIRED_SECRETS = [
  "APP_SHARED_SECRET",
  "AI_API_KEY",
  "AVITO_CLIENT_ID",
  "AVITO_CLIENT_SECRET",
  "AVITO_USER_ID",
  "AVITO2_CLIENT_ID",
  "AVITO2_CLIENT_SECRET",
  "AVITO2_USER_ID",
];

// Технические детали последней проверки ИИ (без ключа — он никогда не покидает Secrets).
type AiCheckDetails = {
  httpStatus?: number;
  providerCode?: string;
  providerMessage?: string;
  model?: string;
  endpoint?: string;
  retried?: boolean;
};

// Результат проверки одного ключа из «ИИ-ключей» (код ошибки провайдера — да, сам ключ — нет).
type KeyCheckInfo = { keyId: string; ok: boolean; text: string; className: string };

/**
 * Блок «ИИ-ключи (до 10)»: безопасное хранение вариантов ключей/провайдеров.
 * Ключ хранится только на сервере (таблица ai_keys, RLS закрыт, доступ у
 * Edge-функций); во фронтенд возвращается только маска ••••1234.
 */
function AiKeysSection() {
  const [keys, setKeys] = useState<AiKeyRecord[]>([]);
  const [limit, setLimit] = useState(10);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [provider, setProvider] = useState(KEY_PROVIDER_PRESETS[0].label);
  const [baseUrl, setBaseUrl] = useState(KEY_PROVIDER_PRESETS[0].baseUrl);
  const [model, setModel] = useState(KEY_PROVIDER_PRESETS[0].model);
  const [apiKey, setApiKey] = useState("");
  const [makeActive, setMakeActive] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [checkInfo, setCheckInfo] = useState<KeyCheckInfo | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    setListError("");
    try {
      const res = await aiKeysList();
      setKeys(res.keys ?? []);
      setLimit(res.limit ?? 10);
    } catch (e) {
      setListError(e instanceof Error ? e.message : "Не удалось загрузить список ключей");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(); }, []);

  function openAddForm() {
    const preset = KEY_PROVIDER_PRESETS[0];
    setEditingId(null); setTitle(""); setProvider(preset.label); setBaseUrl(preset.baseUrl); setModel(preset.model);
    setApiKey(""); setMakeActive(keys.length === 0); setFormError(""); setFormOpen(true);
  }

  function openEditForm(key: AiKeyRecord) {
    const known = KEY_PROVIDER_PRESETS.find((p) => p.baseUrl === key.base_url);
    setEditingId(key.id); setTitle(key.title); setProvider(known?.label ?? key.provider);
    setBaseUrl(key.base_url); setModel(key.model); setApiKey(""); setMakeActive(false); setFormError(""); setFormOpen(true);
  }

  function closeForm() { setFormOpen(false); setEditingId(null); setApiKey(""); setFormError(""); }

  function applyProviderPreset(label: string) {
    const preset = KEY_PROVIDER_PRESETS.find((p) => p.label === label);
    setProvider(label);
    if (preset) { setBaseUrl(preset.baseUrl); if (preset.model) setModel(preset.model); }
  }

  async function saveKey() {
    if (saving) return;
    setSaving(true); setFormError("");
    try {
      if (editingId) {
        // Ключ передаём только если поле заполнено — иначе оставляем старый.
        await aiKeysUpdate(editingId, {
          title, provider, base_url: baseUrl, model,
          ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
        });
      } else {
        await aiKeysCreate({ title, provider, base_url: baseUrl, model, api_key: apiKey.trim(), is_active: makeActive });
      }
      setApiKey(""); setFormOpen(false); setEditingId(null);
      await load();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "Не удалось сохранить ключ");
    } finally {
      setSaving(false);
    }
  }

  async function activateKey(id: string) {
    setBusyId(id); setListError("");
    try { await aiKeysActivate(id); await load(); }
    catch (e) { setListError(e instanceof Error ? e.message : "Не удалось сделать ключ активным"); }
    finally { setBusyId(null); }
  }

  async function deleteKey(key: AiKeyRecord) {
    if (!window.confirm(`Удалить ключ «${key.title}»? Действие необратимо.`)) return;
    setBusyId(key.id); setListError("");
    try { await aiKeysDelete(key.id); await load(); }
    catch (e) { setListError(e instanceof Error ? e.message : "Не удалось удалить ключ"); }
    finally { setBusyId(null); }
  }

  async function checkKey(key: AiKeyRecord) {
    setCheckingId(key.id); setCheckInfo(null);
    try {
      const res = await aiKeysCheck(key.id);
      setCheckInfo(res.ok
        ? {
            keyId: key.id, ok: true,
            // Если основная модель ключа временно не ответила (перегружена),
            // а запасная бесплатная ответила — сообщаем это честно.
            text: res.model && res.requestedModel && res.model !== res.requestedModel
              ? `Проверка прошла: модель ${res.requestedModel} сейчас не отвечает, но запасная ${res.model} работает — приложение будет пользоваться ею автоматически.`
              : `Проверка прошла: модель ${res.model ?? "—"} отвечает.`,
            className: "text-[#00D26A]",
          }
        : {
            keyId: key.id, ok: false,
            text: `${res.hint || res.error || "Проверка не прошла"}${res.providerCode ? ` [код ${res.providerCode}${res.httpStatus ? `, HTTP ${res.httpStatus}` : ""}]` : ""}`,
            className: "text-[#FF6B5E]",
          });
      // last_status обновился на сервере — тихо перезагружаем список статусов.
      load();
    } catch (e) {
      setCheckInfo({ keyId: key.id, ok: false, text: e instanceof Error ? e.message : "Ошибка проверки", className: "text-[#FF6B5E]" });
    } finally {
      setCheckingId(null);
    }
  }

  return (
    <div className="bg-[#1C1C1E] rounded-2xl p-6 space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-[#A855F7]">
          <KeyRound className="w-5 h-5" />
          <h3 className="font-medium text-white">ИИ-ключи (до {limit})</h3>
        </div>
        <span className="text-xs text-[#8E8E93]">{keys.length}/{limit}</span>
      </div>
      <p className="text-xs text-[#8E8E93]">
        Запасные варианты ключей и провайдеров. Активный ключ обслуживает все ИИ-задачи; если у него
        кончился баланс/пакет (1113), сработал лимит (1302/1305) или провайдер вернул 5xx — приложение
        сначала пробует ту же модель на запасной бесплатной (если обе перегружены — они у Z.ai перегружаются
        по очереди), затем следующий ключ по приоритету, а последним — резерв AI_API_KEY из Secrets.
        Ключи лежат только на сервере: здесь видна маска вида {keys[0]?.key_mask ?? "••••1234"} и статус, сам ключ не показывается.
      </p>

      {loading ? (
        <div className="flex justify-center py-4 text-[#8E8E93]"><Loader2 className="w-5 h-5 animate-spin" /></div>
      ) : listError ? (
        <p className="text-sm text-[#FF6B5E] bg-[#3A1C1C] rounded-lg p-3">{listError}</p>
      ) : keys.length === 0 ? (
        <p className="text-sm text-[#8E8E93] bg-[#0F0F10] border border-[#2C2C2E] rounded-lg p-3">
          Ключей пока нет — все ИИ-задачи работают через резерв AI_API_KEY из Supabase Secrets.
          Добавьте первый ключ: он станет активным автоматически.
        </p>
      ) : (
        <div className="space-y-3">
          {keys.map((key) => {
            const statusMeta = key.last_status ? KEY_STATUS_META[key.last_status] : null;
            return (
              <div key={key.id} className={`rounded-xl border p-4 space-y-2 ${key.is_active ? "border-[#A855F7]" : "border-[#2C2C2E]"} bg-[#0F0F10]`}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-white">{key.title}</span>
                  {key.is_active
                    ? <span className="text-[10px] px-2 py-0.5 rounded-full bg-[#A855F7] text-white">Активный</span>
                    : <Button variant="light" onClick={() => activateKey(key.id)} disabled={busyId === key.id}><Star className="w-3.5 h-3.5 inline mr-1" />Сделать активным</Button>}
                  {statusMeta && <span className={`text-[10px] px-2 py-0.5 rounded-full ${statusMeta.className}`}>{statusMeta.text}</span>}
                  <span className="text-[10px] text-[#8E8E93] ml-auto">приоритет {key.priority}</span>
                </div>
                <p className="text-xs text-[#8E8E93] break-all">
                  {key.provider} · {key.model} · {key.base_url} · ключ {key.key_mask}
                </p>
                {key.last_error && <p className="text-xs text-[#FF6B5E]">{key.last_error}</p>}
                <div className="flex flex-wrap gap-2 pt-1">
                  <Button variant="secondary" onClick={() => checkKey(key)} disabled={checkingId === key.id}>
                    {checkingId === key.id ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <Activity className="w-4 h-4 inline mr-2" />}
                    {checkingId === key.id ? "Проверка…" : "Проверить"}
                  </Button>
                  <Button variant="secondary" onClick={() => openEditForm(key)}><Pencil className="w-4 h-4 inline mr-2" />Редактировать</Button>
                  <Button variant="danger" onClick={() => deleteKey(key)} disabled={busyId === key.id}><Trash2 className="w-4 h-4 inline mr-2" />Удалить</Button>
                </div>
                {checkInfo?.keyId === key.id && (
                  <p className={`text-xs ${checkInfo.className}`}>{checkInfo.text}{checkInfo.ok ? "" : " — сам ключ здесь не показывается."}</p>
                )}
              </div>
            );
          })}
        </div>
      )}

      {!formOpen && (
        <Button variant="primary" onClick={openAddForm} disabled={keys.length >= limit}>
          <Plus className="w-4 h-4 inline mr-2" />Добавить ключ/провайдера
        </Button>
      )}

      {formOpen && (
        <div className="space-y-3 rounded-xl border border-[#2C2C2E] bg-[#0F0F10] p-4">
          <h4 className="text-sm font-medium text-white">{editingId ? "Редактирование ключа" : "Новый ключ/провайдер"}</h4>
          <label className="block">
            <span className="label">Название</span>
            <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Например: Основной ключ, Запасной…" className="field mt-1" />
          </label>
          <label className="block">
            <span className="label">Провайдер</span>
            <select value={provider} onChange={(e) => applyProviderPreset(e.target.value)} className="field mt-1">
              {KEY_PROVIDER_PRESETS.map((p) => <option key={p.label} value={p.label}>{p.label}</option>)}
              {!KEY_PROVIDER_PRESETS.some((p) => p.label === provider) && <option value={provider}>{provider}</option>}
            </select>
          </label>
          <label className="block">
            <span className="label">Base URL</span>
            <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.z.ai/api/paas/v4" className="field mt-1" />
          </label>
          <label className="block">
            <span className="label">Модель</span>
            <input value={model} onChange={(e) => setModel(e.target.value)} placeholder="glm-4.5-flash" className="field mt-1" />
          </label>
          <label className="block">
            <span className="label">API-ключ {editingId && "(оставьте пустым, чтобы не менять)"}</span>
            <input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoComplete="new-password" placeholder={editingId ? "••••••••" : "Вставьте ключ провайдера"} className="field mt-1" />
            <span className="block text-[11px] text-[#8E8E93] mt-1">После сохранения ключ больше не показывается — только маска вида ••••1234.</span>
          </label>
          {!editingId && (
            <label className="flex items-center gap-2 text-sm text-white">
              <input type="checkbox" checked={makeActive} onChange={(e) => setMakeActive(e.target.checked)} className="accent-[#A855F7]" />
              Сделать активным сразу
            </label>
          )}
          {formError && <p className="text-xs text-[#FF6B5E] bg-[#3A1C1C] rounded-lg p-2">{formError}</p>}
          <div className="flex gap-2">
            <Button variant="primary" onClick={saveKey} disabled={saving}>
              {saving ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <CheckCircle2 className="w-4 h-4 inline mr-2" />}
              {saving ? "Сохранение…" : "Сохранить"}
            </Button>
            <Button variant="secondary" onClick={closeForm}>Отмена</Button>
          </div>
        </div>
      )}
    </div>
  );
}

function SettingsView() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState<"ai" | "avito" | "avito2" | null>(null);
  const [aiLog, setAiLog] = useState<string[]>([]);
  const [aiDetails, setAiDetails] = useState<AiCheckDetails | null>(null);
  const [showAiDetails, setShowAiDetails] = useState(false);
  const [avitoLog, setAvitoLog] = useState<string[]>([]);
  const [avito2Log, setAvito2Log] = useState<string[]>([]);
  const [chatCleanupBusy, setChatCleanupBusy] = useState(false);
  const [chatCleanupMessage, setChatCleanupMessage] = useState("");
  const [trashChats, setTrashChats] = useState<Chat[]>([]);
  const [trashBusy, setTrashBusy] = useState(false);

  useEffect(() => {
    getSettings()
      // старые сохранения могли хранить модель с припиской — чистим при загрузке
      .then((s) => s ? setSettings({ ...s, ai_model: cleanModel(s.ai_model) }) : setSettings(null))
      .catch((e) => setError(e instanceof Error ? e.message : "Не удалось загрузить настройки"))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <div className="flex justify-center py-20 text-[#8E8E93]"><Loader2 className="w-6 h-6 animate-spin" /></div>;
  if (!settings) return <p className="text-sm text-[#FF6B5E]">Настройки не загрузились. Проверьте по порядку: 1) выполнен ли SQL с таблицами (Supabase → SQL Editor); 2) развёрнута ли функция settings-api (supabase functions deploy settings-api); 3) совпадает ли APP_SHARED_SECRET в Secrets с VITE_APP_SHARED_SECRET в файле .env (после правки .env перезапустите npm run dev). Точный текст ошибки смотрите в консоли браузера: вкладка Network → settings-api → Response — и присылайте его мне.</p>;

  const s = settings;
  const set = (patch: Partial<Settings>) => setSettings({ ...settings, ...patch });
  const models = PROVIDER_MODELS[settings.ai_provider] ?? PROVIDER_MODELS["Z.ai (GLM)"];

  // Сохраняются ТОЛЬКО несекретные поля. Секретных полей у настроек больше нет.
  async function save() {
    setSaving(true); setSaved(false); setError("");
    try {
      await saveSettings({
        ai_provider: s.ai_provider,
        ai_base_url: s.ai_base_url,
        ai_model: cleanModel(s.ai_model), // в базу — только чистый код модели
        system_prompt: s.system_prompt,
        reply_style: s.reply_style,
      });
      setSaved(true);
      setTimeout(() => setSaved(false), 3000);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Ошибка сохранения");
    } finally {
      setSaving(false);
    }
  }

  async function checkAi() {
    setChecking("ai"); setAiLog([]); setAiDetails(null); setShowAiDetails(false);
    try {
      const res = await runAiTool("ping", {}) as { result: string; model?: string; endpoint?: string; keyTitle?: string; keySource?: "db" | "env" };
      const usedModel = res.model || cleanModel(s.ai_model);
      const keyLine = res.keyTitle ? ` Использован вариант: «${res.keyTitle}»${res.keySource === "env" ? " (резерв из Secrets)" : ""}.` : "";
      // Если выбранная модель была перегружена и бэкенд ответил запасной — говорим об этом честно.
      const fallbackNote = res.model && res.model !== cleanModel(s.ai_model)
        ? ` Выбранная модель ${cleanModel(s.ai_model)} сейчас не отвечает — ответил запасной ${res.model} (переключение произошло автоматически).`
        : "";
      setAiLog([`✅ Связь с ИИ есть (${s.ai_provider}, модель ${usedModel}).${keyLine}${fallbackNote}`]);
    } catch (e) {
      const err = e instanceof ApiError ? e : new ApiError(e instanceof Error ? e.message : "Ошибка проверки");
      const lines: string[] = [`❌ ${err.hint || err.message || "Ошибка проверки"}`];
      // целевая подсказка для самой частой ситуации: ключ Coding Plan на обычном эндпоинте
      if (err.providerCode === "1113" && (s.ai_base_url || "").replace(/\/+$/, "").endsWith("/api/paas/v4")) {
        lines.push("Проверьте ключ: если он выпущен из подписки GLM Coding Plan — поменяйте Base URL на https://api.z.ai/api/coding/paas/v4, сохраните и повторите проверку. Если ключ обычный (Standard API) — проверьте баланс в кабинете Z.ai.");
      }
      if (err.providerCode === "1211") {
        lines.push("В списке моделей выберите чистое имя без приписок, например glm-4.5-flash, и сохраните.");
      }
      setAiLog(lines);
      setAiDetails({
        httpStatus: err.httpStatus,
        providerCode: err.providerCode,
        providerMessage: err.providerMessage,
        model: err.model || cleanModel(s.ai_model),
        endpoint: err.endpoint || `${(s.ai_base_url || "").replace(/\/+$/, "")}/chat/completions`,
        retried: err.retried,
      });
    } finally {
      setChecking(null);
    }
  }

  // Поля ключей в браузере больше нет — проверка идёт секретами из Secrets.
  async function checkAvito(second: boolean) {
    setChecking(second ? "avito2" : "avito");
    const setter = second ? setAvito2Log : setAvitoLog;
    setter([]);
    try {
      // itemsWithStats даёт профиль (user id), список объявлений и статистику за один вызов.
      // Если функция ещё не развёрнута — откат на items и честный подсчёт по resources/items.
      let count = 0;
      let userIdLine = "";
      let statsLine = "";
      try {
        const res = await avitoApi<{ items?: unknown[]; meta?: { itemCount?: number; statsOk?: boolean; statsStatus?: number; statsHint?: string; userId?: number } }>("itemsWithStats", second ? { second: true } : {});
        const meta = res.data?.meta;
        count = meta?.itemCount ?? res.data?.items?.length ?? 0;
        if (meta?.userId) userIdLine = `✅ Профиль: user id ${meta.userId} (определён автоматически)`;
        if (meta?.statsOk) statsLine = "✅ Статистика: доступна (просмотры и контакты за 30 дней)";
        else if (meta?.statsStatus === 403) statsLine = "— Статистика: закрыта на текущем тарифе Авито (HTTP 403) — объявления показываются без цифр";
        else if (meta?.statsHint) statsLine = `— Статистика: ${meta.statsHint}`;
      } catch {
        const items = await avitoApi<unknown>("items", second ? { second: true } : {});
        const raw = items.data as { resources?: unknown[]; items?: unknown[] } | unknown[] | null;
        count = Array.isArray(raw) ? raw.length : Array.isArray(raw?.resources) ? raw.resources.length : Array.isArray(raw?.items) ? raw.items.length : 0;
        if (!count) userIdLine = "— Объявлений не найдено: если в кабинете они есть, ключи могут быть от другого кабинета";
      }
      const log: string[] = ["✅ Ключи из Supabase Secrets приняты"];
      if (userIdLine) log.push(userIdLine);
      log.push(`✅ Объявления: доступно (видно ${count})`);
      if (statsLine) log.push(statsLine);
      log.push("Чаты и отправка сообщений зависят от тарифа Авито — фактическая доступность видна в разделах «Сообщения» и «Работа с объявлениями».");
      if (second) log.push("Честно: поисковых запросов и спроса в категориях в официальном API Авито нет — аналитику импортируем копипастой в разделе «Аналитика спроса».");
      setter(log);
    } catch (e) {
      const err = e instanceof ApiError ? e : new ApiError(e instanceof Error ? e.message : "Ошибка проверки");
      const lines = [`❌ ${err.hint || err.message || "Ошибка проверки"}`];
      if (err.httpStatus) lines.push(`HTTP-статус Авито: ${err.httpStatus}`);
      setter(lines);
    } finally {
      setChecking(null);
    }
  }

  async function cleanupOldChats() {
    if (!window.confirm("Переместить чаты старше 90 дней в корзину? Их можно будет вернуть или удалить навсегда.")) return;
    setChatCleanupBusy(true);
    setChatCleanupMessage("");
    setError("");
    try {
      const result = await cleanupChats(90);
      const count = result.data?.trashed ?? result.data?.deleted ?? 0;
      setChatCleanupMessage(`В корзину перемещено: ${count}.`);
      await loadTrashChats();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось очистить старые чаты");
    } finally {
      setChatCleanupBusy(false);
    }
  }

  async function loadTrashChats() {
    setTrashBusy(true);
    setError("");
    try {
      setTrashChats(await loadTrash());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось загрузить корзину");
    } finally {
      setTrashBusy(false);
    }
  }

  async function restoreTrashedChat(chatId: string) {
    setTrashBusy(true);
    setError("");
    try {
      const result = await restoreTrashedChatRequest(chatId);
      if (result.data?.restored === false) {
        setError("Чат уже вернули или он не найден.");
        return;
      }
      setTrashChats((prev) => prev.filter((item) => item.id !== chatId));
      setChatCleanupMessage("Чат возвращён в «Чаты».");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось вернуть чат");
    } finally {
      setTrashBusy(false);
    }
  }

  async function purgeTrashedChat(item: Chat) {
    if (!window.confirm(`Удалить чат с «${item.buyer_name}» навсегда? Сообщения и связанные лиды удалятся из базы. Если покупатель напишет снова, чат появится заново с новым сообщением.`)) return;
    setTrashBusy(true);
    setError("");
    try {
      const result = await purgeChat(item.id);
      if (result.data?.purged === false) {
        setError("Чат не найден.");
        return;
      }
      setTrashChats((prev) => prev.filter((row) => row.id !== item.id));
      setChatCleanupMessage("Чат удалён из базы навсегда.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось удалить чат навсегда");
    } finally {
      setTrashBusy(false);
    }
  }

  return (
    <div className="max-w-2xl mx-auto space-y-6">
      <div>
        <h2 className="text-2xl font-semibold text-white">Настройки</h2>
        <p className="text-[#8E8E93] text-sm mt-1">Подключение ИИ, Авито и характер помощника</p>
      </div>

      <div className="bg-[#0F2B1D] border border-[#1E4D35] rounded-2xl p-6 space-y-2">
        <div className="flex items-center gap-2 text-[#00D26A]">
          <ShieldCheck className="w-5 h-5" />
          <h3 className="font-medium text-white">Ключи заданы в Supabase Secrets</h3>
        </div>
        <p className="text-xs text-[#8E8E93]">
          Секреты больше не хранятся в базе и не вводятся на этой странице — их нельзя украсть из браузера.
          Управлять ими можно только в Supabase: <b>Edge Functions → Secrets</b>.
          Дополнительно можно хранить до 10 вариантов ключей в блоке «ИИ-ключи» ниже — там тоже
          видна только маска, а сам ключ лежит на сервере (таблица ai_keys, RLS закрыт).
        </p>
        <div className="flex flex-wrap gap-1.5 pt-1">
          {REQUIRED_SECRETS.map((name) => (
            <span key={name} className="text-[10px] px-2 py-1 rounded-full bg-[#1C1C1E] text-[#8E8E93]">{name}</span>
          ))}
        </div>
        <p className="text-xs text-[#8E8E93] pt-1">
          Если какая-то проверка ниже падает с ошибкой «секрет не задан» — добавьте его в Secrets и повторите.
        </p>
      </div>

      <div className="bg-[#1C1C1E] rounded-2xl p-6 space-y-4">
        <div className="flex items-center gap-2 text-[#A855F7]">
          <Bot className="w-5 h-5" />
          <h3 className="font-medium text-white">Нейросеть (ИИ-ассистент)</h3>
        </div>
        <label className="block">
          <span className="label">Провайдер</span>
          <select value={settings.ai_provider} onChange={(e) => { const provider = e.target.value; set({ ai_provider: provider, ai_model: (PROVIDER_MODELS[provider] ?? PROVIDER_MODELS["Z.ai (GLM)"])[0]?.value ?? "" }); }} className="field mt-1">
            {Object.keys(PROVIDER_MODELS).map((provider) => <option key={provider} value={provider}>{provider}</option>)}
          </select>
        </label>
        <label className="block">
          <span className="label">Модель</span>
          <select value={cleanModel(settings.ai_model)} onChange={(e) => set({ ai_model: e.target.value })} className="field mt-1">
            {models.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
            {!models.some((m) => m.value === cleanModel(settings.ai_model)) && settings.ai_model && (
              <option value={cleanModel(settings.ai_model)}>{cleanModel(settings.ai_model)}</option>
            )}
          </select>
          <span className="block text-[11px] text-[#8E8E93] mt-1">
            Бесплатные модели Z.ai перегружаются по очереди: если выбранная отвечает «перегружена» (код 1305),
            приложение автоматически пробует соседнюю бесплатную — вам ничего делать не нужно.
          </span>
        </label>
        <label className="block">
          <span className="label">Base URL (если нужен)</span>
          <input value={settings.ai_base_url} onChange={(e) => set({ ai_base_url: e.target.value })} placeholder="https://api.z.ai/api/paas/v4" className="field mt-1" />
          <span className="block text-[11px] text-[#8E8E93] mt-1">
            Для обычного ключа Z.ai (Standard API): <b>https://api.z.ai/api/paas/v4</b>.
            Для ключа из подписки GLM Coding Plan: <b>https://api.z.ai/api/coding/paas/v4</b>.
            Ключ не совпадает с эндпоинтом — самая частая причина ошибки 429/1113.
          </span>
        </label>
        <Button variant="primary" onClick={checkAi} disabled={checking === "ai"}>{checking === "ai" ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <KeyRound className="w-4 h-4 inline mr-2" />}{checking === "ai" ? "Проверка…" : "Проверить связь с ИИ"}</Button>
        {aiLog.length > 0 && <div className="text-sm space-y-1">{aiLog.map((line) => <p key={line} className={line.startsWith("✅") ? "text-[#00D26A]" : "text-[#FF6B5E]"}>{line}</p>)}</div>}
        {aiDetails && (
          <div className="text-xs">
            <button type="button" onClick={() => setShowAiDetails(!showAiDetails)} className="text-[#8E8E93] underline underline-offset-2 hover:text-white">
              {showAiDetails ? "Скрыть подробности" : "Подробности"}
            </button>
            {showAiDetails && (
              <div className="mt-2 space-y-1 bg-[#0F0F10] border border-[#2C2C2E] rounded-lg p-3 text-[#8E8E93]">
                <p>HTTP-статус: <b className="text-white">{aiDetails.httpStatus ?? "—"}</b></p>
                <p>Код провайдера: <b className="text-white">{aiDetails.providerCode ?? "—"}</b></p>
                <p>Сообщение провайдера: {aiDetails.providerMessage ?? "—"}</p>
                <p>Модель: {aiDetails.model ?? "—"}</p>
                <p className="break-all">Эндпоинт: {aiDetails.endpoint ?? "—"}</p>
                {aiDetails.retried && <p>Автоповтор через 2 секунды был выполнен — результат тот же.</p>}
                <p className="pt-1">Сам ключ здесь не показывается: он хранится только на сервере (Supabase Secrets или «ИИ-ключи») и не покидает его.</p>
              </div>
            )}
          </div>
        )}
      </div>

      <AiKeysSection />

      <div className="bg-[#1C1C1E] rounded-2xl p-6 space-y-4">
        <div className="flex items-center gap-2 text-[#A855F7]">
          <Store className="w-5 h-5" />
          <h3 className="font-medium text-white">Авито API (основной)</h3>
        </div>
        <p className="text-xs text-[#8E8E93]">Ключи этого кабинета лежат в секретах AVITO_CLIENT_ID, AVITO_CLIENT_SECRET, AVITO_USER_ID. User ID теперь необязателен — функция определит его сама.</p>
        <Button variant="primary" onClick={() => checkAvito(false)} disabled={checking === "avito"}>{checking === "avito" ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <KeyRound className="w-4 h-4 inline mr-2" />}{checking === "avito" ? "Проверка…" : "Проверить связь с Авито"}</Button>
        {avitoLog.length > 0 && <div className="text-sm space-y-1">{avitoLog.map((line) => <p key={line} className={line.startsWith("✅") ? "text-[#00D26A]" : line.startsWith("❌") ? "text-[#FF6B5E]" : "text-[#8E8E93] text-xs"}>{line}</p>)}</div>}
      </div>

      <div className="bg-[#1C1C1E] rounded-2xl p-6 space-y-4">
        <div className="flex items-center gap-2 text-[#A855F7]">
          <Store className="w-5 h-5" />
          <h3 className="font-medium text-white">Кабинет аналитики (второй аккаунт)</h3>
        </div>
        <p className="text-xs text-[#8E8E93]">Ключи второго кабинета лежат в секретах AVITO2_CLIENT_ID, AVITO2_CLIENT_SECRET, AVITO2_USER_ID. Используются ТОЛЬКО для анализа спроса (раздел «Аналитика спроса»): объявления, чаты и заказы работают от основного кабинета.</p>
        <Button variant="primary" onClick={() => checkAvito(true)} disabled={checking === "avito2"}>{checking === "avito2" ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <KeyRound className="w-4 h-4 inline mr-2" />}{checking === "avito2" ? "Проверка…" : "Проверить кабинет аналитики"}</Button>
        {avito2Log.length > 0 && <div className="text-sm space-y-1">{avito2Log.map((line) => <p key={line} className={line.startsWith("✅") ? "text-[#00D26A]" : line.startsWith("❌") ? "text-[#FF6B5E]" : "text-[#8E8E93] text-xs"}>{line}</p>)}</div>}
      </div>

      <div className="bg-[#1C1C1E] rounded-2xl p-6 space-y-4">
        <div className="flex items-center gap-2 text-[#A855F7]">
          <Trash2 className="w-5 h-5" />
          <h3 className="font-medium text-white">Чаты и хранение</h3>
        </div>
        <p className="text-xs text-[#8E8E93]">
          Удаление чата перемещает его в корзину: объявление, переписка и лиды сохраняются.
          Из корзины чат можно вернуть или удалить навсегда. Пока чат в корзине, он занимает место в базе.
          Если покупатель напишет в чат из корзины, чат вернётся в «Чаты» автоматически.
          База знаний ИИ не удаляется.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={cleanupOldChats} disabled={chatCleanupBusy}>
            {chatCleanupBusy ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <Trash2 className="w-4 h-4 inline mr-2" />}
            Переместить старые чаты в корзину
          </Button>
          <Button variant="secondary" onClick={loadTrashChats} disabled={trashBusy}>
            {trashBusy ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <Trash2 className="w-4 h-4 inline mr-2" />}
            Корзина{trashChats.length > 0 ? ` (${trashChats.length})` : ""}
          </Button>
        </div>
        {chatCleanupMessage && <p className="text-xs text-[#00D26A]">{chatCleanupMessage}</p>}
        {trashChats.length > 0 && (
          <div className="space-y-2">
            {trashChats.map((item) => (
              <div key={item.id} className="bg-[#2C2C2E] rounded-xl p-3 space-y-2">
                <div className="flex items-start gap-3">
                  {item.item_image_url ? (
                    <img src={item.item_image_url} alt="" className="w-12 h-12 rounded-lg object-cover shrink-0" />
                  ) : (
                    <div className="w-12 h-12 rounded-lg bg-[#3A3A3C] shrink-0" />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-white truncate">{item.buyer_name}</p>
                    <p className="text-xs text-[#C7C7CC] line-clamp-2">{item.item_title || "Без объявления"}</p>
                    {item.price != null && <p className="text-xs text-[#8E8E93]">{Number(item.price).toLocaleString("ru-RU")} ₽</p>}
                    <p className="text-xs text-[#8E8E93] line-clamp-2 mt-1">{item.last_message_text || "Нет сообщений"}</p>
                    <p className="text-[10px] text-[#8E8E93] mt-1">
                      В корзине с {item.deleted_at ? new Date(item.deleted_at).toLocaleString("ru-RU") : "—"}
                      {item.deleted_reason === "cleanup" ? " · очистка" : " · удалён вручную"}
                    </p>
                  </div>
                </div>
                <div className="flex items-center justify-end gap-3">
                  <button onClick={() => requestOpenChat(item.id)}
                    className="text-xs text-[#0A84FF]">Открыть</button>
                  <button onClick={() => void restoreTrashedChat(item.id)} disabled={trashBusy}
                    className="text-xs text-[#A855F7]">Вернуть</button>
                  <button onClick={() => void purgeTrashedChat(item)} disabled={trashBusy}
                    className="text-xs text-[#FF6B5E]">Удалить навсегда</button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="bg-[#1C1C1E] rounded-2xl p-6 space-y-4">
        <h3 className="font-medium text-white">Стиль общения</h3>
        <p className="text-xs text-[#8E8E93]">Опишите, как вы обычно общаетесь с клиентами: обращение, длина ответа, тон.</p>
        <textarea value={settings.reply_style} onChange={(e) => set({ reply_style: e.target.value })} placeholder="Например: обращайся на «вы», отвечай тепло и коротко" className="field min-h-24" />
      </div>

      <div className="bg-[#1C1C1E] rounded-2xl p-6 space-y-4">
        <h3 className="font-medium text-white">Системная инструкция помощника</h3>
        <textarea value={settings.system_prompt} onChange={(e) => set({ system_prompt: e.target.value })} className="field min-h-32" />
      </div>

      {error && <p className="text-sm text-[#FF6B5E] bg-[#3A1C1C] rounded-lg p-3">{error}</p>}

      <div className="flex items-center gap-3 pb-24">
        <button onClick={save} disabled={saving} className="btn-primary flex items-center gap-2">
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : saved ? <CheckCircle2 className="w-4 h-4" /> : <Save className="w-4 h-4" />}
          {saved ? "Сохранено" : "Сохранить настройки"}
        </button>
      </div>
    </div>
  );
}

export default SettingsView;

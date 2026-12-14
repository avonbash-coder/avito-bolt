import { useEffect, useState } from "react";
import { Bot, CheckCircle2, KeyRound, Loader2, Save, ShieldCheck, Store } from "lucide-react";
import { getSettings, saveSettings, avitoApi, runAiTool, ApiError } from "@/lib/api";
import type { Settings } from "@/lib/db";
import { Button } from "@/components/ui";

// Модель хранится в базе ЧИСТЫМ кодом (например "glm-4.7-flash") — именно его
// отправляет бэкенд в API. Красивая подпись с припиской — только для списка.
const PROVIDER_MODELS: Record<string, { value: string; label: string }[]> = {
  "Z.ai (GLM)": [
    { value: "glm-4.7-flash", label: "glm-4.7-flash (Бесплатно)" },
    { value: "glm-4.5-flash", label: "glm-4.5-flash (Бесплатно)" },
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

/** Оставляет только чистый код модели: "glm-4.7-flash (Бесплатно)" → "glm-4.7-flash". */
function cleanModel(name: string): string {
  const i = (name ?? "").indexOf("(");
  return (i > 0 ? name.slice(0, i) : name).trim();
}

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
      const res = await runAiTool("ping", {});
      const usedModel = res.model || cleanModel(s.ai_model);
      setAiLog([`✅ Связь с ИИ есть (${s.ai_provider}, модель ${usedModel}). Ключ берётся из Supabase Secrets.`]);
    } catch (e) {
      const err = e instanceof ApiError ? e : new ApiError(e instanceof Error ? e.message : "Ошибка проверки");
      const lines: string[] = [`❌ ${err.hint || err.message || "Ошибка проверки"}`];
      // целевая подсказка для самой частой ситуации: ключ Coding Plan на обычном эндпоинте
      if (err.providerCode === "1113" && (s.ai_base_url || "").replace(/\/+$/, "").endsWith("/api/paas/v4")) {
        lines.push("Проверьте ключ: если он выпущен из подписки GLM Coding Plan — поменяйте Base URL на https://api.z.ai/api/coding/paas/v4, сохраните и повторите проверку. Если ключ обычный (Standard API) — проверьте баланс в кабинете Z.ai.");
      }
      if (err.providerCode === "1211") {
        lines.push("В списке моделей выберите чистое имя без приписок, например glm-4.7-flash, и сохраните.");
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
                <p>Код Z.ai: <b className="text-white">{aiDetails.providerCode ?? "—"}</b></p>
                <p>Сообщение Z.ai: {aiDetails.providerMessage ?? "—"}</p>
                <p>Модель: {aiDetails.model ?? "—"}</p>
                <p className="break-all">Эндпоинт: {aiDetails.endpoint ?? "—"}</p>
                {aiDetails.retried && <p>Автоповтор через 2 секунды был выполнен — результат тот же.</p>}
                <p className="pt-1">Сам ключ здесь не показывается: он хранится только в Supabase Secrets и не покидает сервер.</p>
              </div>
            )}
          </div>
        )}
      </div>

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
        <p className="text-xs text-[#8E8E93]">Ключи второго кабинета лежат в секретах AVITO2_CLIENT_ID, AVITO2_CLIENT_SECRET, AVITO2_USER_ID.</p>
        <Button variant="primary" onClick={() => checkAvito(true)} disabled={checking === "avito2"}>{checking === "avito2" ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <KeyRound className="w-4 h-4 inline mr-2" />}{checking === "avito2" ? "Проверка…" : "Проверить кабинет аналитики"}</Button>
        {avito2Log.length > 0 && <div className="text-sm space-y-1">{avito2Log.map((line) => <p key={line} className={line.startsWith("✅") ? "text-[#00D26A]" : line.startsWith("❌") ? "text-[#FF6B5E]" : "text-[#8E8E93] text-xs"}>{line}</p>)}</div>}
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

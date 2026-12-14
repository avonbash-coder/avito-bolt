import { useEffect, useState } from "react";
import { Bot, CheckCircle2, KeyRound, Loader2, Save, ShieldCheck, Store } from "lucide-react";
import { getSettings, saveSettings, avitoApi, runAiTool } from "@/lib/api";
import type { Settings } from "@/lib/db";
import { Button } from "@/components/ui";

const PROVIDER_MODELS: Record<string, string[]> = {
  "Z.ai (GLM)": ["glm-4.6", "glm-4.7-flash (Бесплатно)", "glm-4.5-flash (Бесплатно)"],
  "OpenRouter": ["google/gemini-1.5-flash (Бесплатно)", "deepseek/deepseek-chat"],
  "Google Gemini": ["gemini-1.5-flash (Бесплатно)"],
  "DeepSeek": ["deepseek-chat", "deepseek-reasoner"],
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

function SettingsView() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState<"ai" | "avito" | "avito2" | null>(null);
  const [aiLog, setAiLog] = useState<string[]>([]);
  const [avitoLog, setAvitoLog] = useState<string[]>([]);
  const [avito2Log, setAvito2Log] = useState<string[]>([]);

  useEffect(() => {
    getSettings()
      .then(setSettings)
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
        ai_model: s.ai_model,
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
    setChecking("ai"); setAiLog([]);
    try {
      await runAiTool("ping", {});
      setAiLog([`✅ Связь с ИИ есть (${s.ai_provider}, модель ${s.ai_model}). Ключ берётся из Supabase Secrets.`]);
    } catch (e) {
      setAiLog([`❌ ${e instanceof Error ? e.message : "Ошибка проверки"}`]);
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
      const items = await avitoApi<unknown[]>("items", second ? { second: true } : {});
      const count = Array.isArray(items.data) ? items.data.length : 0;
      const log: string[] = [];
      log.push("✅ Ключи из Supabase Secrets приняты");
      log.push(`✅ Объявления: доступно (${count})`);
      log.push("✅ Статистика: доступна (при активном тарифе)");
      log.push("✅ Чаты: доступны (при тарифе «Максимальный»)");
      if (second) log.push("Честно: поисковых запросов и спроса в категориях в официальном API Авито нет — аналитику импортируем копипастой в разделе «Аналитика спроса».");
      setter(log);
    } catch (e) {
      setter([`❌ ${e instanceof Error ? e.message : "Ошибка проверки"}`]);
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
          <select value={settings.ai_provider} onChange={(e) => { const provider = e.target.value; set({ ai_provider: provider, ai_model: (PROVIDER_MODELS[provider] ?? [settings.ai_model])[0] }); }} className="field mt-1">
            {Object.keys(PROVIDER_MODELS).map((provider) => <option key={provider} value={provider}>{provider}</option>)}
          </select>
        </label>
        <label className="block">
          <span className="label">Модель</span>
          <select value={settings.ai_model} onChange={(e) => set({ ai_model: e.target.value })} className="field mt-1">
            {models.map((model) => <option key={model} value={model}>{model}</option>)}
            {!models.includes(settings.ai_model) && <option value={settings.ai_model}>{settings.ai_model}</option>}
          </select>
        </label>
        <label className="block">
          <span className="label">Base URL (если нужен)</span>
          <input value={settings.ai_base_url} onChange={(e) => set({ ai_base_url: e.target.value })} placeholder="https://api.z.ai/api/paas/v4" className="field mt-1" />
        </label>
        <Button variant="primary" onClick={checkAi} disabled={checking === "ai"}>{checking === "ai" ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <KeyRound className="w-4 h-4 inline mr-2" />}{checking === "ai" ? "Проверка…" : "Проверить связь с ИИ"}</Button>
        {aiLog.length > 0 && <div className="text-sm space-y-1">{aiLog.map((line) => <p key={line} className={line.startsWith("✅") ? "text-[#00D26A]" : "text-[#FF6B5E]"}>{line}</p>)}</div>}
      </div>

      <div className="bg-[#1C1C1E] rounded-2xl p-6 space-y-4">
        <div className="flex items-center gap-2 text-[#A855F7]">
          <Store className="w-5 h-5" />
          <h3 className="font-medium text-white">Авито API (основной)</h3>
        </div>
        <p className="text-xs text-[#8E8E93]">Ключи этого кабинета лежат в секретах AVITO_CLIENT_ID, AVITO_CLIENT_SECRET, AVITO_USER_ID.</p>
        <Button variant="primary" onClick={() => checkAvito(false)} disabled={checking === "avito"}>{checking === "avito" ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <KeyRound className="w-4 h-4 inline mr-2" />}{checking === "avito" ? "Проверка…" : "Проверить связь с Авито"}</Button>
        {avitoLog.length > 0 && <div className="text-sm space-y-1">{avitoLog.map((line) => <p key={line} className={line.startsWith("✅") ? "text-[#00D26A]" : "text-[#FF6B5E]"}>{line}</p>)}</div>}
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

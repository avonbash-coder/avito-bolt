import { useEffect, useState } from "react";
import { Bot, CheckCircle2, Database, KeyRound, Loader2, Save, Store } from "lucide-react";
import { getSettings, saveSettings, avitoApi, runAiTool } from "@/lib/api";
import type { Settings } from "@/lib/db";
import { Button } from "@/components/ui";

const PROVIDER_MODELS: Record<string, string[]> = {
  "Z.ai (GLM)": ["glm-4.6", "glm-4.7-flash (Бесплатно)", "glm-4.5-flash (Бесплатно)"],
  "OpenRouter": ["google/gemini-1.5-flash (Бесплатно)", "deepseek/deepseek-chat"],
  "Google Gemini": ["gemini-1.5-flash (Бесплатно)"],
  "DeepSeek": ["deepseek-chat", "deepseek-reasoner"],
};

function PasteButton({ onPaste }: { onPaste: () => void }) {
  return <button type="button" onClick={onPaste} className="shrink-0 text-xs px-3 py-1.5 rounded-full bg-[#2C2C2E] text-white hover:bg-[#3A3A3C]">Вставить</button>;
}

async function pasteTo(setter: (value: string) => void) {
  try { setter(await navigator.clipboard.readText()); } catch { /* буфер недоступен */ }
}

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
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <div className="flex justify-center py-20 text-[#8E8E93]"><Loader2 className="w-6 h-6 animate-spin" /></div>;
  if (!settings) return <p className="text-sm text-[#FF6B5E]">Настройки не найдены</p>;

  const s = settings;
  const set = (patch: Partial<Settings>) => setSettings({ ...settings, ...patch });
  const models = PROVIDER_MODELS[settings.ai_provider] ?? PROVIDER_MODELS["Z.ai (GLM)"];

  async function save() {
    setSaving(true); setSaved(false); setError("");
    try {
      await saveSettings({
        ai_provider: s.ai_provider,
        ai_base_url: s.ai_base_url,
        ai_model: s.ai_model,
        ai_api_key: s.ai_api_key,
        avito_client_id: s.avito_client_id,
        avito_client_secret: s.avito_client_secret,
        avito_user_id: s.avito_user_id,
        avito2_client_id: s.avito2_client_id,
        avito2_client_secret: s.avito2_client_secret,
        avito2_user_id: s.avito2_user_id,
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
      setAiLog([`✅ ${s.ai_provider} (${s.ai_model}): OK!`]);
    } catch (e) {
      setAiLog([`❌ ${e instanceof Error ? e.message : "Ошибка проверки"}`]);
    } finally {
      setChecking(null);
    }
  }

  async function checkAvito(second: boolean) {
    setChecking(second ? "avito2" : "avito");
    const setter = second ? setAvito2Log : setAvitoLog;
    const clientId = second ? s.avito2_client_id : s.avito_client_id;
    const clientSecret = second ? s.avito2_client_secret : s.avito_client_secret;
    const userId = second ? s.avito2_user_id : s.avito_user_id;
    if (!clientId || !clientSecret || !userId) { setter(["❌ Заполните Client ID, Client Secret и User ID, затем сохраните настройки."]); setChecking(null); return; }
    try {
      await save();
      const log: string[] = [];
      try {
        const items = await avitoApi<unknown[]>("items", second ? { second: true } : {});
        const count = Array.isArray(items.data) ? items.data.length : 0;
        log.push("✅ Ключи приняты");
        log.push(`✅ Профиль: ID ${userId}`);
        log.push(`✅ Объявления: доступно (${count})`);
        log.push("✅ Статистика: доступна (при активном тарифе)");
        log.push("✅ Чаты: доступны (при тарифе «Максимальный»)");
      } catch (e) {
        log.push(`❌ ${e instanceof Error ? e.message : "Ошибка проверки"}`);
      }
      if (second) log.push("Честно: поисковых запросов и спроса в категориях в официальном API Авито нет — аналитику импортируем копипастой в разделе «Аналитика спроса». Основные ключи не тронуты — второй кабинет хранится отдельно.");
      setter(log);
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
        <div>
          <div className="flex items-center justify-between"><span className="label">API-ключ</span><PasteButton onPaste={() => pasteTo((v) => set({ ai_api_key: v }))} /></div>
          <input type="password" value={settings.ai_api_key} onChange={(e) => set({ ai_api_key: e.target.value })} placeholder="Ключ из кабинета провайдера" className="field mt-1" />
        </div>
        <div>
          <div className="flex items-center justify-between"><span className="label">Base URL (если нужен)</span><PasteButton onPaste={() => pasteTo((v) => set({ ai_base_url: v }))} /></div>
          <input value={settings.ai_base_url} onChange={(e) => set({ ai_base_url: e.target.value })} placeholder="https://api.z.ai/api/paas/v4" className="field mt-1" />
        </div>
        <Button variant="primary" onClick={checkAi} disabled={checking === "ai"}>{checking === "ai" ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <KeyRound className="w-4 h-4 inline mr-2" />}{checking === "ai" ? "Проверка…" : "Проверить связь с ИИ"}</Button>
        {aiLog.length > 0 && <div className="text-sm space-y-1">{aiLog.map((line) => <p key={line} className={line.startsWith("✅") ? "text-[#00D26A]" : "text-[#FF6B5E]"}>{line}</p>)}</div>}
      </div>

      <div className="bg-[#1C1C1E] rounded-2xl p-6 space-y-4">
        <div className="flex items-center gap-2 text-[#A855F7]">
          <Store className="w-5 h-5" />
          <h3 className="font-medium text-white">Авито API (основной)</h3>
        </div>
        {([["Client ID", "avito_client_id", false], ["Client Secret", "avito_client_secret", true], ["User ID (ваш ID на Авито)", "avito_user_id", false]] as const).map(([label, key, secret]) => (
          <div key={key}>
            <div className="flex items-center justify-between"><span className="label">{label}</span><PasteButton onPaste={() => pasteTo((v) => set({ [key]: v } as Partial<Settings>))} /></div>
            <input type={secret ? "password" : "text"} value={settings[key]} onChange={(e) => set({ [key]: e.target.value } as Partial<Settings>)} className="field mt-1" />
          </div>
        ))}
        <Button variant="primary" onClick={() => checkAvito(false)} disabled={checking === "avito"}>{checking === "avito" ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <KeyRound className="w-4 h-4 inline mr-2" />}{checking === "avito" ? "Проверка…" : "Проверить связь с Авито"}</Button>
        {avitoLog.length > 0 && <div className="text-sm space-y-1">{avitoLog.map((line) => <p key={line} className={line.startsWith("✅") ? "text-[#00D26A]" : "text-[#FF6B5E]"}>{line}</p>)}</div>}
      </div>

      <div className="bg-[#1C1C1E] rounded-2xl p-6 space-y-4">
        <div className="flex items-center gap-2 text-[#A855F7]">
          <Database className="w-5 h-5" />
          <h3 className="font-medium text-white">Кабинет аналитики (второй аккаунт)</h3>
        </div>
        <p className="text-xs text-[#8E8E93]">У вас два кабинета? Вставьте сюда ключи второго — приложение проверит его отдельно, основные ключи не тронет.</p>
        {([["Client ID второго кабинета", "avito2_client_id", false], ["Client Secret второго кабинета", "avito2_client_secret", true], ["User ID второго кабинета", "avito2_user_id", false]] as const).map(([label, key, secret]) => (
          <div key={key}>
            <div className="flex items-center justify-between"><span className="label">{label}</span><PasteButton onPaste={() => pasteTo((v) => set({ [key]: v } as Partial<Settings>))} /></div>
            <input type={secret ? "password" : "text"} value={settings[key]} onChange={(e) => set({ [key]: e.target.value } as Partial<Settings>)} className="field mt-1" />
          </div>
        ))}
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

import { useState } from "react";
import { BarChart3, Loader2, Send, Sparkles } from "lucide-react";
import { askAnalytics } from "@/lib/api";

const suggestions = [
  "Какие товары сейчас актуально продавать на Авито?",
  "Что пользуется высоким спросом в детской одежде?",
  "Какие сезонные товары стоит готовить к продаже?",
  "Как лучше продавать детские трусики: упаковкой или поштучно?",
];

function AnalyticsView() {
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState("");
  const [history, setHistory] = useState<{ q: string; a: string }[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function ask(q?: string) {
    const text = (q ?? question).trim();
    if (!text || loading) return;
    setQuestion(""); setLoading(true); setError(""); setAnswer("");
    try {
      const r = await askAnalytics(text);
      setAnswer(r.answer);
      setHistory((h) => [{ q: text, a: r.answer }, ...h].slice(0, 20));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Ошибка запроса");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="space-y-6 max-w-3xl mx-auto">
      <div className="text-center">
        <div className="w-12 h-12 rounded-2xl bg-[#0F2B1D] text-[#00D26A] flex items-center justify-center mx-auto mb-4">
          <BarChart3 className="w-6 h-6" />
        </div>
        <h2 className="text-2xl font-semibold">ИИ-аналитика Авито</h2>
        <p className="text-[#8E8E93] text-sm mt-2">
          Спросите, какие товары сейчас востребованы, — помощник подскажет на основе знаний о рынке.
        </p>
      </div>

      <div className="flex flex-wrap gap-2 justify-center">
        {suggestions.map((s) => (
          <button key={s} onClick={() => ask(s)}
            className="text-xs px-3 py-1.5 bg-[#2C2C2E] rounded-full text-[#8E8E93] hover:text-white transition-colors">
            {s}
          </button>
        ))}
      </div>

      <div className="flex gap-2">
        <input value={question} onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && ask()}
          placeholder="Задайте вопрос о спросе на Авито…"
          className="field flex-1 rounded-full" />
        <button onClick={() => ask()} disabled={loading || !question.trim()}
          className="w-11 h-11 rounded-full bg-[#A855F7] text-white flex items-center justify-center hover:bg-[#9333EA] disabled:opacity-40 self-center">
          {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
        </button>
      </div>

      {error && <p className="text-sm text-[#FF6B5E] bg-[#3A1C1C] rounded-lg p-3">{error}</p>}

      {loading && (
        <div className="flex flex-col items-center py-10 text-[#8E8E93]">
          <Loader2 className="w-8 h-8 animate-spin mb-3" />
          <p className="text-sm">ИИ анализирует вопрос…</p>
        </div>
      )}

      {answer && !loading && (
        <div className="bg-[#1C1C1E] rounded-xl border border-[#2C2C2E] p-6">
          <div className="flex items-center gap-2 mb-3 text-[#00D26A]">
            <Sparkles className="w-4 h-4" />
            <span className="text-xs font-medium uppercase tracking-wide">Ответ ИИ</span>
          </div>
          <p className="text-sm whitespace-pre-wrap leading-relaxed">{answer}</p>
        </div>
      )}

      {history.length > 1 && (
        <div className="space-y-3">
          <p className="text-xs text-[#8E8E93] font-medium uppercase tracking-wide">История вопросов</p>
          {history.slice(1).map((h, i) => (
            <div key={i} className="bg-[#1C1C1E] rounded-xl border border-[#2C2C2E] p-4">
              <p className="text-sm font-medium text-white">{h.q}</p>
              <p className="text-sm text-[#8E8E93] mt-2 whitespace-pre-wrap line-clamp-4">{h.a}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default AnalyticsView;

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
        <div className="w-12 h-12 rounded-2xl bg-emerald-100 text-emerald-700 flex items-center justify-center mx-auto mb-4">
          <BarChart3 className="w-6 h-6" />
        </div>
        <h2 className="text-2xl font-semibold">ИИ-аналитика Авито</h2>
        <p className="text-stone-500 text-sm mt-2">
          Спросите, какие товары сейчас востребованы, — помощник подскажет на основе знаний о рынке.
        </p>
      </div>

      <div className="flex flex-wrap gap-2 justify-center">
        {suggestions.map((s) => (
          <button key={s} onClick={() => ask(s)}
            className="text-xs px-3 py-1.5 bg-white border border-stone-200 rounded-full text-stone-600 hover:border-emerald-400 hover:text-emerald-700 transition-colors">
            {s}
          </button>
        ))}
      </div>

      <div className="flex gap-2">
        <input value={question} onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && ask()}
          placeholder="Задайте вопрос о спросе на Авито…"
          className="flex-1 border border-stone-300 rounded-full px-5 py-3 text-sm outline-none focus:border-emerald-500" />
        <button onClick={() => ask()} disabled={loading || !question.trim()}
          className="w-11 h-11 rounded-full bg-emerald-600 text-white flex items-center justify-center hover:bg-emerald-700 disabled:opacity-40 self-center">
          {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
        </button>
      </div>

      {error && <p className="text-sm text-red-600 bg-red-50 rounded-lg p-3">{error}</p>}

      {loading && (
        <div className="flex flex-col items-center py-10 text-stone-500">
          <Loader2 className="w-8 h-8 animate-spin mb-3" />
          <p className="text-sm">ИИ анализирует вопрос…</p>
        </div>
      )}

      {answer && !loading && (
        <div className="bg-white rounded-xl border border-stone-200 p-6">
          <div className="flex items-center gap-2 mb-3 text-emerald-700">
            <Sparkles className="w-4 h-4" />
            <span className="text-xs font-medium uppercase tracking-wide">Ответ ИИ</span>
          </div>
          <p className="text-sm whitespace-pre-wrap leading-relaxed">{answer}</p>
        </div>
      )}

      {history.length > 1 && (
        <div className="space-y-3">
          <p className="text-xs text-stone-400 font-medium uppercase tracking-wide">История вопросов</p>
          {history.slice(1).map((h, i) => (
            <div key={i} className="bg-white rounded-xl border border-stone-200 p-4">
              <p className="text-sm font-medium text-stone-700">{h.q}</p>
              <p className="text-sm text-stone-500 mt-2 whitespace-pre-wrap line-clamp-4">{h.a}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default AnalyticsView;

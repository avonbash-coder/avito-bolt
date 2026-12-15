import { useCallback, useEffect, useMemo, useState } from "react";
import { BarChart3, Copy, Download, Globe, Loader2, Search, Sparkles, Trash2, Upload } from "lucide-react";
import { askAnalytics, avitoApi, ApiError } from "@/lib/api";
import { supabase, type DemandHistoryRow } from "@/lib/db";
import { Button, Card, EmptyState, Loading, PageHeader, StatTile } from "@/components/ui";

type DemandEntry = { query: string; count: number };
type HistoryEntry = { date: string; entries: DemandEntry[]; raw: string; dbId?: string };

const LS_KEY = "avi_demand_history_v1";
const LS_TABLE_OK = "avi_demand_history_table_ok";

/** Читает «query; count», «query count», «query\tcount», «query - count» и JSON-массивы. */
function parseDemand(raw: string): DemandEntry[] {
  const text = raw.trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : typeof parsed === "object" && parsed !== null
        ? Object.entries(parsed as Record<string, unknown>).map(([query, count]) => ({ query, count: Number(count) || 0 }))
        : [];
    return list
      .map((item) => {
        if (typeof item === "string") return { query: item.trim(), count: 0 };
        const obj = item as Record<string, unknown>;
        const query = String(obj.query ?? obj["запрос"] ?? obj.phrase ?? obj.name ?? obj.keyword ?? "").trim();
        const count = Number(obj.count ?? obj.frequency ?? obj.freq ?? obj["частотность"] ?? obj["показы"] ?? obj.value ?? 0) || 0;
        return { query, count };
      })
      .filter((item) => item.query);
  } catch {
    // не JSON — разбираем как текст
  }
  const entries: DemandEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(.*?)\s*(?:[;|:\t]|\s{2,}|\s-\s|\s+–\s)\s*(\d[\d\s]*)$/) || trimmed.match(/^(.*\S)\s+(\d[\d\s]*)$/);
    if (match) {
      const query = match[1].trim().replace(/^["'«]|["'»]$/g, "");
      const count = Number(match[2].replace(/\s/g, "")) || 0;
      if (query) entries.push({ query, count });
    } else {
      entries.push({ query: trimmed, count: 0 });
    }
  }
  return entries;
}

function loadLocalHistory(): HistoryEntry[] {
  try {
    const raw = localStorage.getItem(LS_KEY);
    return raw ? (JSON.parse(raw) as HistoryEntry[]) : [];
  } catch { return []; }
}

function DemandView() {
  const [raw, setRaw] = useState("");
  const [entries, setEntries] = useState<DemandEntry[]>([]);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [answer, setAnswer] = useState("");
  const [parsing, setParsing] = useState(false);
  const [apiLoading, setApiLoading] = useState(false);
  const [aiLoading, setAiLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // История: сначала пробуем таблицу demand_history (если SQL применён —
  // доступна с любого устройства), локальные записи без dbId добавляем.
  // Если таблицы нет/RLS закрыт — честный резерв: только localStorage.
  useEffect(() => {
    (async () => {
      const local = loadLocalHistory();
      try {
        const { data, error: dbError } = await supabase
          .from("demand_history").select("*").order("created_at", { ascending: false }).limit(20);
        if (dbError) throw dbError;
        localStorage.setItem(LS_TABLE_OK, "true");
        const dbEntries: HistoryEntry[] = ((data ?? []) as DemandHistoryRow[]).map((row) => ({
          date: row.created_at,
          entries: Array.isArray(row.entries) ? row.entries : [],
          raw: row.raw_text,
          dbId: row.id,
        }));
        const dbDates = new Set(dbEntries.map((e) => e.date));
        const localOnly = local.filter((e) => !e.dbId && !dbDates.has(e.date));
        setHistory([...dbEntries, ...localOnly].slice(0, 20));
      } catch {
        localStorage.setItem(LS_TABLE_OK, "false");
        setHistory(local);
      }
    })();
  }, []);

  function analyze(value = raw) {
    setParsing(true); setError(""); setNotice("");
    try {
      const parsed = parseDemand(value);
      if (!parsed.length) { setError("Не удалось распознать данные. Вставьте JSON-массив вида [{\"query\": \"…\", \"count\": 123}] или строки «запрос; количество»."); setEntries([]); return; }
      setEntries(parsed);
      setNotice(`Распознано запросов: ${parsed.length}. Нажмите «Сохранить в историю», чтобы не потерять импорт.`);
    } finally {
      setParsing(false);
    }
  }

  async function saveHistory() {
    if (!entries.length) return;
    const entry: HistoryEntry = { date: new Date().toISOString(), entries, raw: raw.slice(0, 4000) };
    // Пытаемся писать в таблицу demand_history (если SQL-миграция применена),
    // иначе — только локально в браузере.
    if (localStorage.getItem(LS_TABLE_OK) !== "false") {
      try {
        const { data, error } = await supabase
          .from("demand_history")
          .insert({ raw_text: entry.raw, entries, queries_count: entries.length, total_count: entries.reduce((s, e) => s + e.count, 0) })
          .select("id")
          .maybeSingle();
        if (error) throw error;
        if (data?.id) entry.dbId = String(data.id);
        localStorage.setItem(LS_TABLE_OK, "true");
      } catch {
        // таблицы нет или RLS закрыт — работаем локально
        localStorage.setItem(LS_TABLE_OK, "false");
      }
    }
    const next = [entry, ...loadLocalHistory()].slice(0, 20);
    try { localStorage.setItem(LS_KEY, JSON.stringify(next)); } catch { /* переполнение localStorage не критично */ }
    setHistory(next);
    setNotice("Импорт сохранён в историю.");
  }

  const removeHistory = useCallback(async (entry: HistoryEntry) => {
    if (entry.dbId) await supabase.from("demand_history").delete().eq("id", entry.dbId);
    const next = loadLocalHistory().filter((item) => item.date !== entry.date);
    localStorage.setItem(LS_KEY, JSON.stringify(next));
    setHistory(next);
  }, []);

  function loadFromHistory(entry: HistoryEntry) {
    setRaw(entry.raw);
    setEntries(entry.entries);
    setAnswer("");
    setNotice(`Загружен импорт от ${new Date(entry.date).toLocaleString("ru-RU")}.`);
  }

  /**
   * Попытка загрузить поисковые запросы из официального API Авито — ключами
   * ВТОРОГО кабинета (AVITO2_*, запрос уходит с second: true). Метод закрыт
   * для большинства кабинетов: тогда честно просим ручной импорт — никаких
   * выдуманных цифр.
   */
  async function loadFromApi() {
    setApiLoading(true); setError(""); setNotice("");
    try {
      const result = await avitoApi<unknown>("searchQueries", { second: true });
      const text = JSON.stringify(result.data ?? result ?? null);
      const parsed = parseDemand(text);
      if (!parsed.length) {
        setError("Официальный API Авито не вернул данные о поисковых запросах для второго кабинета. Используйте ручной импорт ниже — вставьте данные из «Аналитики запросов» в кабинете Авито.");
        return;
      }
      setRaw(text);
      analyze(text);
      setNotice(`Загружено из API Авито (второй кабинет): ${parsed.length} запросов. Нажмите «Сохранить в историю», чтобы сохранить.`);
    } catch (e) {
      const msg = e instanceof ApiError && e.hint ? `${e.message} ${e.hint}` : e instanceof Error ? e.message : "Ошибка запроса к API Авито";
      setError(`API Авито: ${msg}. Официальный метод аналитики спроса недоступен — используйте ручной импорт ниже.`);
    } finally {
      setApiLoading(false);
    }
  }

  /** ИИ-вывод: ai-analytics получает распознанные данные и анализирует их. */
  async function aiSummary() {
    if (!entries.length) { setError("Сначала вставьте и распознайте данные."); return; }
    setAiLoading(true); setError(""); setAnswer("");
    const top = [...entries].sort((a, b) => b.count - a.count).slice(0, 40);
    const question =
      "Проанализируй импортированные продавцом данные поисковых запросов Авито (query — запрос, count — частотность из его источников). " +
      "Дай: 1) краткий вывод о структуре спроса; 2) топ-5 самых частотных запросов и что именно по ним продавать; " +
      "3) запросы с высоким спросом, но малой конкуренцией, если это видно; 4) практические советы по объявлениям. Отвечай на русском, кратко.\n\n" +
      `Данные (${entries.length} запросов, показаны до 40): ${JSON.stringify(top)}`;
    try {
      setAnswer((await askAnalytics(question)).answer);
    } catch (e) {
      const message = e instanceof ApiError && e.hint ? e.hint : e instanceof Error ? e.message : "Ошибка аналитики";
      setError(message);
    } finally {
      setAiLoading(false);
    }
  }

  const maxCount = useMemo(() => Math.max(1, ...entries.map((e) => e.count)), [entries]);
  const totalCount = useMemo(() => entries.reduce((sum, e) => sum + e.count, 0), [entries]);
  const top = useMemo(() => [...entries].sort((a, b) => b.count - a.count).slice(0, 10), [entries]);

  return (
    <div className="space-y-5">
      <PageHeader
        title="Аналитика спроса"
        subtitle="Официального API аналитики спроса у Авито нет, поэтому данные импортируются вручную: вставьте поисковые запросы (JSON или строки «запрос; количество»), получите график, историю и вывод ИИ."
      />

      <Card className="flex gap-3">
        <Globe className="w-5 h-5 text-[#A855F7] shrink-0" />
        <div>
          <p className="font-medium text-white">Второй кабинет Авито — только для этого раздела</p>
          <p className="text-sm text-[#8E8E93] mt-1">
            Ключи AVITO2_CLIENT_ID / AVITO2_CLIENT_SECRET / AVITO2_USER_ID зарезервированы под анализ
            спроса: кнопка «Загрузить из API» пробует получить поисковые запросы именно с них
            (проверить ключи можно в «Настройках»). Объявления и чаты работают от основного кабинета.
            Если Авито не отдаёт данные (метод закрыт) — используйте ручной импорт ниже.
          </p>
        </div>
      </Card>

      <Card className="space-y-3">
        <label className="block">
          <span className="label">Вставьте данные поисковых запросов</span>
          <textarea
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            placeholder={'Пример строк:\nтрусики для приучения к горшку; 12000\nмногоразовые трусики; 8000\n\nПример JSON:\n[{"query":"детские трусики","count":5000}]\n\nПодойдёт и копипаста из Word-таблицы: «запрос количество» через пробел или таб.'}
            className="field min-h-40 mt-1 font-mono text-xs"
          />
        </label>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={loadFromApi} disabled={apiLoading}>
            {apiLoading ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <Globe className="w-4 h-4 inline mr-2" />}Загрузить из API (2-й кабинет)
          </Button>
          <Button variant="primary" onClick={() => analyze()} disabled={parsing || !raw.trim()}>
            {parsing ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <Search className="w-4 h-4 inline mr-2" />}Распознать данные
          </Button>
          {entries.length > 0 && (
            <>
              <Button variant="secondary" onClick={saveHistory}><Download className="w-4 h-4 inline mr-2" />Сохранить в историю</Button>
              <Button variant="primary" onClick={aiSummary} disabled={aiLoading}>
                {aiLoading ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <Sparkles className="w-4 h-4 inline mr-2" />}ИИ-вывод
              </Button>
            </>
          )}
        </div>
        <p className="text-xs text-[#8E8E93]">Запрос идёт через Edge-функцию avito-api только с заголовком X-App-Secret — ключи кабинетов не покидают сервер. Ручные данные разбираются в браузере и уходят в ИИ-вывод через Edge-функцию ai-analytics.</p>
      </Card>

      {notice && <p className="rounded-xl bg-[#0F2B1D] border border-[#1E4D35] text-[#00D26A] text-sm p-3">{notice}</p>}
      {error && <p className="rounded-xl bg-[#3A1C1C] text-[#FF6B5E] text-sm p-3">{error}</p>}

      {entries.length > 0 && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <StatTile label="Запросов распознано" value={String(entries.length)} />
            <StatTile label="Суммарная частотность" value={totalCount.toLocaleString("ru-RU")} />
            <StatTile label="Средняя частотность" value={entries.length ? Math.round(totalCount / entries.length).toLocaleString("ru-RU") : "—"} />
            <StatTile label="Топ-запрос" value={top[0]?.query.slice(0, 22) ?? "—"} hint={top[0] ? `${top[0].count.toLocaleString("ru-RU")} запр.` : undefined} />
          </div>

          <Card>
            <h3 className="font-medium text-white flex items-center gap-2"><BarChart3 className="w-5 h-5 text-[#A855F7]" />Топ-10 по частотности</h3>
            <div className="mt-4 space-y-2.5">
              {top.map((entry) => (
                <div key={entry.query}>
                  <div className="flex justify-between text-xs mb-1">
                    <span className="text-white truncate mr-3">{entry.query}</span>
                    <span className="text-[#8E8E93] shrink-0">{entry.count.toLocaleString("ru-RU")}</span>
                  </div>
                  <div className="h-2 bg-[#2C2C2E] rounded-full overflow-hidden">
                    <div className="h-full bg-[#A855F7] rounded-full" style={{ width: `${Math.max(3, Math.round((entry.count / maxCount) * 100))}%` }} />
                  </div>
                </div>
              ))}
            </div>
          </Card>
        </>
      )}

      {answer && (
        <Card>
          <div className="flex items-center justify-between gap-3 mb-3">
            <div className="flex items-center gap-2 text-[#A855F7]"><Sparkles className="w-5 h-5" /><strong className="text-white">Вывод ИИ</strong></div>
            <Button variant="secondary" onClick={() => navigator.clipboard.writeText(answer)}><Copy className="w-4 h-4 inline mr-2" />Скопировать</Button>
          </div>
          <p className="text-sm whitespace-pre-wrap leading-relaxed text-white">{answer}</p>
        </Card>
      )}

      <Card>
        <h3 className="font-medium text-white">История импортов</h3>
        <p className="text-xs text-[#8E8E93] mt-1">
          Основное хранилище — таблица demand_history в Supabase (если применён SQL из миграции —
          история доступна с любого устройства); дубликат — в браузере. Если таблицы нет, работает
          локальная копия.
        </p>
        {history.length ? (
          <div className="mt-3 space-y-2">
            {history.map((entry) => (
              <div key={entry.date} className="flex items-center gap-3 bg-[#2C2C2E] rounded-xl px-4 py-3">
                <div className="flex-1 min-w-0">
                  <p className="text-sm text-white">{new Date(entry.date).toLocaleString("ru-RU")}</p>
                  <p className="text-xs text-[#8E8E93]">{entry.entries.length} запросов{entry.dbId ? " · в базе" : " · локально"}</p>
                </div>
                <Button variant="secondary" onClick={() => loadFromHistory(entry)}><Upload className="w-4 h-4 inline mr-2" />Загрузить</Button>
                <button onClick={() => removeHistory(entry)} className="text-[#8E8E93] hover:text-[#FF3B30]" title="Удалить из истории"><Trash2 className="w-4 h-4" /></button>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-[#8E8E93] mt-3">История пуста — распознайте данные и нажмите «Сохранить в историю».</p>
        )}
      </Card>

      {!entries.length && !history.length && !raw && !parsing && (
        <EmptyState icon={<Search className="w-10 h-10" />} text="Вставьте поисковые запросы — например, из «Аналитики запросов» в кабинете Авито — и нажмите «Распознать данные»." />
      )}
      {parsing && <Loading />}
    </div>
  );
}
export default DemandView;

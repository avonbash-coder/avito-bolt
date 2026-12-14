import { useCallback, useEffect, useState } from "react";
import { Check, Copy, Heart, Loader2, Plus, Save, Sparkles } from "lucide-react";
import { runAiTool, ApiError } from "@/lib/api";
import { supabase, type ReviewRow } from "@/lib/db";
import { Button, Card, EmptyState, Loading, PageHeader } from "@/components/ui";

function ReviewsView() {
  const [rows, setRows] = useState<ReviewRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [form, setForm] = useState({ buyer_name: "", order_ref: "", review_text: "" });
  const [aiLoadingId, setAiLoadingId] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const { data, error } = await supabase.from("reviews").select("*").order("created_at", { ascending: false });
    if (error) setError(error.message);
    setRows(data ?? []);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  async function add() {
    if (!form.buyer_name.trim()) { setError("Укажите имя покупателя."); return; }
    setSaving(true); setError("");
    const { error } = await supabase.from("reviews").insert({
      buyer_name: form.buyer_name.trim(),
      order_ref: form.order_ref.trim(),
      review_text: form.review_text.trim(),
      status: "draft",
    });
    setSaving(false);
    if (error) { setError(error.message); return; }
    setForm({ buyer_name: "", order_ref: "", review_text: "" });
    setShowForm(false);
    load();
  }

  /** Локальное редактирование текста (сохранение — по кнопке «Сохранить черновик»). */
  function edit(id: string, review_text: string) {
    setRows((prev) => prev.map((row) => (row.id === id ? { ...row, review_text } : row)));
  }

  /** Черновик отзыва о покупателе: ai-tools учитывает reply_style, system_prompt и reply_templates. */
  async function generate(row: ReviewRow) {
    setAiLoadingId(row.id); setError("");
    try {
      const result = await runAiTool("reviewForBuyer", {
        buyer: row.buyer_name,
        order: row.order_ref || "не указан",
        note: "покупатель получил посылку, попросите ответный отзыв",
      });
      edit(row.id, result.result);
      const { error } = await supabase.from("reviews").update({ review_text: result.result }).eq("id", row.id);
      if (error) setError(`ИИ написал текст, но сохранить его не удалось: ${error.message}`);
      else setNotice(`Черновик отзыва для «${row.buyer_name}» готов и сохранён.`);
    } catch (e) {
      const message = e instanceof ApiError && e.hint ? e.hint : e instanceof Error ? e.message : "ИИ не смог написать отзыв";
      setError(message);
    } finally {
      setAiLoadingId(null);
    }
  }

  async function saveDraft(row: ReviewRow) {
    setSavingId(row.id); setError(""); setNotice("");
    const { error } = await supabase.from("reviews").update({ review_text: row.review_text }).eq("id", row.id);
    setSavingId(null);
    if (error) setError(`Не удалось сохранить: ${error.message}`);
    else setNotice("Черновик сохранён.");
  }

  async function markSent(row: ReviewRow) {
    setError(""); setNotice("");
    if (!row.review_text.trim()) { setError("Сначала сохраните текст отзыва."); return; }
    const { error } = await supabase.from("reviews").update({ status: "sent" }).eq("id", row.id);
    if (error) { setError(`Не удалось обновить статус: ${error.message}`); return; }
    setNotice(`Отзыв для «${row.buyer_name}» отмечен отправленным. Отправьте его вручную в приложении Авито.`);
    load();
  }

  async function copyText(row: ReviewRow) {
    try { await navigator.clipboard.writeText(row.review_text); setCopiedId(row.id); setTimeout(() => setCopiedId(null), 2000); }
    catch { setError("Браузер не дал доступ к буферу обмена — скопируйте текст вручную."); }
  }

  const draftCount = rows.filter((r) => r.status === "draft").length;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Отзывы"
        subtitle="Подготовьте отзыв о покупателе: ИИ напишет черновик с учётом вашего стиля ответа и шаблонов, вы сохраните его и отправите вручную в Авито."
        actions={<Button variant={showForm ? "secondary" : "primary"} onClick={() => setShowForm(!showForm)}><Plus className="w-4 h-4 inline mr-2" />{showForm ? "Скрыть форму" : "Добавить покупателя"}</Button>}
      />

      {rows.length > 0 && <p className="text-xs text-[#8E8E93]">Всего отзывов: {rows.length} · черновиков: {draftCount}</p>}
      {notice && <p className="rounded-xl bg-[#0F2B1D] border border-[#1E4D35] text-[#00D26A] text-sm p-3">{notice}</p>}
      {error && <p className="rounded-xl bg-[#3A1C1C] text-[#FF6B5E] text-sm p-3">{error}</p>}

      {showForm && (
        <Card className="space-y-3">
          <h3 className="font-medium text-white">Новый отзыв</h3>
          <div className="grid grid-cols-2 gap-3">
            <input value={form.buyer_name} onChange={(e) => setForm({ ...form, buyer_name: e.target.value })} placeholder="Имя покупателя" className="field" />
            <input value={form.order_ref} onChange={(e) => setForm({ ...form, order_ref: e.target.value })} placeholder="Номер заказа / товар" className="field" />
          </div>
          <textarea value={form.review_text} onChange={(e) => setForm({ ...form, review_text: e.target.value })} placeholder="Текст (можно оставить пустым и написать с ИИ)" className="field min-h-20" />
          <Button variant="primary" onClick={add} disabled={saving}>{saving ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : null}Сохранить</Button>
        </Card>
      )}

      {loading ? <Loading /> : rows.length ? (
        <div className="space-y-3">
          {rows.map((row) => (
            <Card key={row.id}>
              <div className="flex items-start justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <p className="font-medium text-white">{row.buyer_name}</p>
                  <p className="text-xs text-[#8E8E93] mt-1">Заказ: {row.order_ref || "не указан"} · {new Date(row.created_at).toLocaleDateString("ru-RU")}</p>
                </div>
                <span className={`text-[10px] px-2 py-0.5 rounded-full ${row.status === "sent" ? "bg-[#0F2B1D] text-[#00D26A] border border-[#1E4D35]" : "bg-[#2C2C2E] text-[#8E8E93]"}`}>
                  {row.status === "sent" ? "Отправлен" : "Черновик"}
                </span>
              </div>
              <textarea
                value={row.review_text}
                onChange={(e) => edit(row.id, e.target.value)}
                placeholder="Текст отзыва покупателю"
                className="field w-full mt-3 min-h-28"
              />
              <div className="flex flex-wrap gap-2 mt-3">
                <Button variant="primary" onClick={() => generate(row)} disabled={aiLoadingId === row.id}>
                  {aiLoadingId === row.id ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <Sparkles className="w-4 h-4 inline mr-2" />}
                  Сгенерировать ответ ИИ
                </Button>
                <Button variant="secondary" onClick={() => saveDraft(row)} disabled={savingId === row.id}>
                  {savingId === row.id ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <Save className="w-4 h-4 inline mr-2" />}
                  Сохранить черновик
                </Button>
                <Button variant="secondary" onClick={() => copyText(row)}>
                  {copiedId === row.id ? <Check className="w-4 h-4 inline mr-2 text-[#00D26A]" /> : <Copy className="w-4 h-4 inline mr-2" />}
                  {copiedId === row.id ? "Скопировано" : "Скопировать"}
                </Button>
                {row.status === "draft" && (
                  <Button variant="secondary" onClick={() => markSent(row)}>
                    <Check className="w-4 h-4 inline mr-2" />Отметить отправленным
                  </Button>
                )}
              </div>
            </Card>
          ))}
        </div>
      ) : (
        <EmptyState icon={<Heart className="w-10 h-10" />} text="Добавьте покупателя после получения посылки." />
      )}

      <Card className="flex gap-3">
        <Heart className="w-5 h-5 text-[#A855F7] shrink-0" />
        <div>
          <p className="font-medium text-white">Честно про отправку</p>
          <p className="text-sm text-[#8E8E93] mt-1">
            Официальное API Авито не позволяет публиковать отзывы программно. Текст готовится здесь — скопируйте кнопкой и отправьте в приложении Авито.
          </p>
        </div>
      </Card>
    </div>
  );
}
export default ReviewsView;

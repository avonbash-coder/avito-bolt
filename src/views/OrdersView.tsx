import { useCallback, useEffect, useState } from "react";
import { CheckCheck, ClipboardList, Loader2, Plus, RefreshCw, RotateCcw, X } from "lucide-react";
import { avitoApi } from "@/lib/api";
import { supabase, type Order } from "@/lib/db";
import { Button, Card, EmptyState, Loading, PageHeader } from "@/components/ui";

function OrdersView() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState("");
  const [returning, setReturning] = useState<Order | null>(null);
  const [returnReason, setReturnReason] = useState("Покупатель отказался от покупки");
  const [savingReturn, setSavingReturn] = useState(false);
  const [returnDone, setReturnDone] = useState("");
  const [done, setDone] = useState("");
  const load = useCallback(async () => { setLoading(true); const { data } = await supabase.from("orders").select("*").order("created_at", { ascending: false }); setOrders(data ?? []); setLoading(false); }, []);
  useEffect(() => { load(); }, [load]);
  async function sync() { setSyncing(true); setError(""); try { const result = await avitoApi<unknown[]>("orders"); const source = Array.isArray(result.orders) ? result.orders : []; for (const item of source as Array<Record<string, unknown>>) await supabase.from("orders").upsert({ external_id: String(item.id ?? ""), item_title: String(item.title ?? "Заказ Авито"), amount: Number(item.amount ?? 0), source: "avito", buyer_name: "Покупатель Авито" }, { onConflict: "external_id" }); await load(); if (!source.length) setError("Официальный API не вернул заказы. У Авито заказы часто приходят через сообщения."); } catch (e) { setError(e instanceof Error ? e.message : "Ошибка загрузки заказов"); } finally { setSyncing(false); } }
  async function add() { await supabase.from("orders").insert({ item_title: "Новая заявка", buyer_name: "Покупатель", amount: 0 }); load(); }
  /** Уведомление после завершения заказа (списание делает триггер в базе). */
  function completedNotice(order: Order) {
    return `Заказ «${order.item_title || "без названия"}» завершён. Со склада списана 1 шт. — запись «Продажа» появилась в разделе «Склад».`;
  }
  /**
   * «Получен покупателем»: списание делает триггер в базе (миграция
   * 20261215140000) — уменьшает остаток варианта на 1 (не ниже 0) и пишет
   * движение type 'sale' (diff = -1) в «Склад». Флаг stock_deducted на
   * заказе защищает от повторного списания — вручную склад тут не трогаем.
   */
  async function received(order: Order) {
    const { error } = await supabase.from("orders").update({ status: "completed" }).eq("id", order.id);
    if (error) { setError(`Не удалось завершить заказ: ${error.message}`); return; }
    setDone(completedNotice(order));
    load();
  }
  /** Возврат / отказ: создаёт запись в returns_tbl и переводит заказ в cancelled. */
  async function confirmReturn() {
    if (!returning) return;
    setSavingReturn(true); setError(""); setReturnDone("");
    try {
      const { error } = await supabase.from("returns_tbl").insert({
        order_ref: returning.external_id || returning.item_title || String(returning.id),
        buyer_name: returning.buyer_name || "Покупатель",
        reason: returnReason.trim() || "Отказ покупателя",
        amount: returning.amount ?? 0,
        status: "received",
      });
      if (error) { setError(`Не удалось создать возврат: ${error.message}`); return; }
      await supabase.from("orders").update({ status: "cancelled" }).eq("id", returning.id);
      setReturnDone(`Заказ «${returning.item_title || "без названия"}» отменён, возврат добавлен в раздел «Возвраты».`);
      setReturning(null);
      load();
    } finally {
      setSavingReturn(false);
    }
  }
  return (
    <div className="space-y-6">
      <PageHeader title="Заказы и заявки" subtitle="Заказы из Авито, а также заявки, которые вы добавили вручную." actions={<><Button variant="secondary" onClick={sync} disabled={syncing}>{syncing ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <RefreshCw className="w-4 h-4 inline mr-2" />}Синхронизировать</Button><Button variant="primary" onClick={add}><Plus className="w-4 h-4 inline mr-2" />Новая заявка</Button></>} />
      {error && <p className="rounded-xl bg-[#3A1C1C] text-[#FF6B5E] p-3 text-sm">{error}</p>}
      {returnDone && <p className="rounded-xl bg-[#0F2B1D] border border-[#1E4D35] text-[#00D26A] p-3 text-sm">{returnDone}</p>}
      {done && <p className="rounded-xl bg-[#0F2B1D] border border-[#1E4D35] text-[#00D26A] p-3 text-sm">{done}</p>}
      {loading ? <Loading /> : orders.length ? (
        <div className="space-y-3">
          {orders.map((order) => (
            <Card key={order.id} className="flex flex-wrap gap-4 items-center">
              <div className="flex-1 min-w-60">
                <p className="font-medium text-white">{order.item_title || "Заказ без названия"}</p>
                <p className="text-sm text-[#8E8E93] mt-1">{order.buyer_name} · {new Date(order.created_at).toLocaleDateString("ru-RU")}</p>
              </div>
              <p className="font-semibold text-white">{order.amount.toLocaleString("ru-RU")} ₽</p>
              <select value={order.status} onChange={async (e) => { await supabase.from("orders").update({ status: e.target.value }).eq("id", order.id); if (e.target.value === "completed") setDone(completedNotice(order)); load(); }} className="field w-auto">
                <option value="new">Новый</option>
                <option value="completed">Завершён</option>
                <option value="cancelled">Отменён</option>
              </select>
              {order.status === "new" && <Button variant="primary" onClick={() => received(order)}><CheckCheck className="w-4 h-4 inline mr-2" />Получен покупателем</Button>}
              {order.status !== "cancelled" && <Button variant="danger" onClick={() => { setReturning(order); setReturnReason("Покупатель отказался от покупки"); }}><RotateCcw className="w-4 h-4 inline mr-2" />Возврат / отказ</Button>}
              <span className="text-xs text-[#8E8E93]">{order.source === "avito" ? "Авито" : "Вручную"}</span>
            </Card>
          ))}
        </div>
      ) : <EmptyState icon={<ClipboardList className="w-10 h-10" />} text="Заказы появятся после синхронизации с Авито или добавления вручную." />}
      {returning && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-50" onClick={() => setReturning(null)}>
          <div className="bg-[#1C1C1E] rounded-2xl max-w-md w-full p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
            <div className="flex justify-between items-center">
              <h3 className="font-semibold text-lg text-white">Возврат / отказ</h3>
              <button onClick={() => setReturning(null)}><X className="w-5 h-5 text-[#8E8E93]" /></button>
            </div>
            <p className="text-sm text-[#8E8E93]">
              Будет создана запись в «Возвратах» (таблица returns_tbl): покупатель {returning.buyer_name || "—"}, сумма {(returning.amount ?? 0).toLocaleString("ru-RU")} ₽.
              Заказ перейдёт в статус «Отменён».
            </p>
            <textarea value={returnReason} onChange={(e) => setReturnReason(e.target.value)} placeholder="Причина возврата" className="field min-h-20" />
            <div className="flex gap-2 justify-end">
              <Button variant="secondary" onClick={() => setReturning(null)}>Отмена</Button>
              <Button variant="danger" onClick={confirmReturn} disabled={savingReturn}>
                {savingReturn ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <RotateCcw className="w-4 h-4 inline mr-2" />}
                Создать возврат
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
export default OrdersView;

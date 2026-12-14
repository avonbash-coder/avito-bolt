import { useCallback, useEffect, useState } from "react";
import { CheckCheck, ClipboardList, Loader2, Plus, RefreshCw } from "lucide-react";
import { avitoApi } from "@/lib/api";
import { supabase, type Order } from "@/lib/db";
import { Button, Card, EmptyState, Loading, PageHeader } from "@/components/ui";

function OrdersView() {
  const [orders, setOrders] = useState<Order[]>([]); const [loading, setLoading] = useState(true); const [syncing, setSyncing] = useState(false); const [error, setError] = useState("");
  const load = useCallback(async () => { setLoading(true); const { data } = await supabase.from("orders").select("*").order("created_at", { ascending: false }); setOrders(data ?? []); setLoading(false); }, []);
  useEffect(() => { load(); }, [load]);
  async function sync() { setSyncing(true); setError(""); try { const result = await avitoApi<unknown[]>("orders"); const source = Array.isArray(result.orders) ? result.orders : []; for (const item of source as Array<Record<string, unknown>>) await supabase.from("orders").upsert({ external_id: String(item.id ?? ""), item_title: String(item.title ?? "Заказ Авито"), amount: Number(item.amount ?? 0), source: "avito", buyer_name: "Покупатель Авито" }, { onConflict: "external_id" }); await load(); if (!source.length) setError("Официальный API не вернул заказы. У Авито заказы часто приходят через сообщения."); } catch (e) { setError(e instanceof Error ? e.message : "Ошибка загрузки заказов"); } finally { setSyncing(false); } }
  async function add() { await supabase.from("orders").insert({ item_title: "Новая заявка", buyer_name: "Покупатель", amount: 0 }); load(); }
  async function received(order: Order) {
    await supabase.from("orders").update({ status: "completed" }).eq("id", order.id);
    const { data: product } = await supabase.from("products").select("id, name").ilike("name", order.item_title).limit(1).maybeSingle();
    if (product) {
      await supabase.from("stock_movements").insert({ product_id: product.id, variant_name: order.item_title, qty: 1, type: "audit", diff: -1 });
      const { data: variant } = await supabase.from("product_variants").select("id, quantity").eq("product_id", product.id).limit(1).maybeSingle();
      if (variant) await supabase.from("product_variants").update({ quantity: Math.max(0, variant.quantity - 1) }).eq("id", variant.id);
    }
    load();
  }
  return <div className="space-y-6"><PageHeader title="Заказы и заявки" subtitle="Заказы из Авито, а также заявки, которые вы добавили вручную." actions={<><Button variant="secondary" onClick={sync} disabled={syncing}>{syncing ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <RefreshCw className="w-4 h-4 inline mr-2" />}Синхронизировать</Button><Button variant="primary" onClick={add}><Plus className="w-4 h-4 inline mr-2" />Новая заявка</Button></>} />{error && <p className="rounded-lg bg-amber-50 text-amber-800 p-3 text-sm">{error}</p>}{loading ? <Loading /> : orders.length ? <div className="space-y-3">{orders.map((order) => <Card key={order.id} className="flex flex-wrap gap-4 items-center"><div className="flex-1 min-w-60"><p className="font-medium">{order.item_title || "Заказ без названия"}</p><p className="text-sm text-stone-500 mt-1">{order.buyer_name} · {new Date(order.created_at).toLocaleDateString("ru-RU")}</p></div><p className="font-semibold">{order.amount.toLocaleString("ru-RU")} ₽</p><select value={order.status} onChange={async (e) => { await supabase.from("orders").update({ status: e.target.value }).eq("id", order.id); load(); }} className="border border-stone-200 rounded-lg px-3 py-2 text-sm"><option value="new">Новый</option><option value="completed">Завершён</option><option value="cancelled">Отменён</option></select>{order.status === "new" && <Button variant="primary" onClick={() => received(order)}><CheckCheck className="w-4 h-4 inline mr-2" />Получен покупателем</Button>}<span className="text-xs text-stone-400">{order.source === "avito" ? "Авито" : "Вручную"}</span></Card>)}</div> : <EmptyState icon={<ClipboardList className="w-10 h-10" />} text="Заказы появятся после синхронизации с Авито или добавления вручную." />}</div>;
}
export default OrdersView;

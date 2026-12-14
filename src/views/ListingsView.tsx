import { useState } from "react";
import { Eye, RefreshCw, ShoppingBag } from "lucide-react";
import { avitoApi } from "@/lib/api";
import { Button, Card, EmptyState, Loading, PageHeader, StatTile } from "@/components/ui";

type Listing = { id?: string | number; title?: string; name?: string; price?: number; status?: string; views?: number; contacts?: number; favorites?: number; url?: string };

function ListingsView() {
  const [items, setItems] = useState<Listing[]>([]);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");
  async function load() { setLoading(true); setMessage(""); try { const result = await avitoApi<Listing[]>("items"); const raw = result.data; const list = Array.isArray(raw) ? raw : ((raw as { items?: Listing[] } | undefined)?.items ?? []); setItems(list); if (!list.length) setMessage("Авито не вернуло объявления. Проверьте доступ к API и тариф аккаунта."); } catch (e) { setMessage(e instanceof Error ? e.message : "Не удалось получить объявления"); } finally { setLoading(false); } }
  const active = items.filter((item) => item.status === "active" || !item.status).length;
  return <div className="space-y-6"><PageHeader title="Мои объявления" subtitle="Данные загружаются только из официального API Авито — без подмены значений." actions={<Button variant="secondary" onClick={load} disabled={loading}><RefreshCw className="w-4 h-4 inline mr-2" />Обновить</Button>} /><div className="grid grid-cols-2 lg:grid-cols-4 gap-3"><StatTile label="Объявлений получено" value={String(items.length)} /><StatTile label="Активных" value={String(active)} /><StatTile label="Просмотров" value={String(items.reduce((sum, item) => sum + (item.views ?? 0), 0))} /><StatTile label="Контактов" value={String(items.reduce((sum, item) => sum + (item.contacts ?? 0), 0))} /></div>{loading ? <Loading /> : items.length ? <div className="grid gap-3">{items.map((item, index) => <Card key={String(item.id ?? index)} className="flex items-center gap-4"><div className="w-12 h-12 rounded-xl bg-stone-100 flex items-center justify-center text-stone-400"><ShoppingBag className="w-5 h-5" /></div><div className="flex-1"><h3 className="font-medium">{item.title ?? item.name ?? "Без названия"}</h3><p className="text-sm text-stone-500 mt-1">{item.price ? `${item.price} ₽` : "Цена не передана Авито"} · {item.status ?? "Статус не передан"}</p></div><div className="text-right text-sm text-stone-500"><p><Eye className="w-4 h-4 inline mr-1" />{item.views ?? "—"}</p><p className="text-xs mt-1">контакты: {item.contacts ?? "—"}</p></div></Card>)}</div> : <EmptyState icon={<ShoppingBag className="w-10 h-10" />} text={message || "Нажмите «Обновить», чтобы загрузить объявления из Авито."} />}</div>;
}
export default ListingsView;

import { useCallback, useEffect, useState } from "react";
import { BellRing, Plus, Trash2 } from "lucide-react";
import { supabase, type Product, type WaitlistKind, type WaitlistRow } from "@/lib/db";
import { requestOpenChat } from "@/lib/nav";
import { Button, Card, EmptyState, Loading, PageHeader } from "@/components/ui";

const KIND_META: Record<WaitlistKind, { label: string; badge: string }> = {
  waitlist: { label: "Лист ожидания", badge: "bg-[#2A1B3D] text-[#C084FC]" },
  deferred: { label: "Отложенная покупка", badge: "bg-[#1C2A3D] text-[#64B5F6]" },
  follow_up: { label: "Follow-up", badge: "bg-[#2C2C2E] text-[#8E8E93]" },
};

function WaitlistView() {
  const [rows, setRows] = useState<WaitlistRow[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState(false);
  const [draft, setDraft] = useState({ name: "", contact: "", desired: "", note: "", product_id: "" });

  const load = useCallback(async () => {
    setLoading(true);
    const [w, p] = await Promise.all([
      supabase.from("waitlist").select("*").order("created_at", { ascending: false }),
      supabase.from("products").select("*").order("name"),
    ]);
    setRows(w.data ?? []);
    setProducts(p.data ?? []);
    setLoading(false);
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function add() {
    if (!draft.name.trim()) return;
    await supabase.from("waitlist").insert({ ...draft, product_id: draft.product_id || null });
    setDraft({ name: "", contact: "", desired: "", note: "", product_id: "" });
    setForm(false);
    void load();
  }

  async function updateStatus(row: WaitlistRow, status: string) {
    await supabase.from("waitlist").update({ status }).eq("id", row.id);
    void load();
  }

  async function remove(row: WaitlistRow) {
    await supabase.from("waitlist").delete().eq("id", row.id);
    void load();
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Лист ожидания"
        subtitle="Лист ожидания, отложенные покупки и follow-up. Когда товар появится или покупатель будет готов, вы сможете связаться с ним."
        actions={<Button variant="primary" onClick={() => setForm(!form)}><Plus className="w-4 h-4 inline mr-2" />Добавить клиента</Button>}
      />

      {form && (
        <Card className="grid md:grid-cols-2 gap-3">
          <input placeholder="Имя" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} className="field" />
          <input placeholder="Телефон или контакт" value={draft.contact} onChange={(e) => setDraft({ ...draft, contact: e.target.value })} className="field" />
          <select value={draft.product_id} onChange={(e) => setDraft({ ...draft, product_id: e.target.value })} className="field">
            <option value="">Товар</option>
            {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <input placeholder="Размер / цвет" value={draft.desired} onChange={(e) => setDraft({ ...draft, desired: e.target.value })} className="field" />
          <textarea placeholder="Заметка" value={draft.note} onChange={(e) => setDraft({ ...draft, note: e.target.value })} className="field md:col-span-2" />
          <Button variant="primary" onClick={() => void add()}>Сохранить</Button>
        </Card>
      )}

      {loading ? <Loading /> : rows.length ? (
        <div className="grid gap-3">
          {rows.map((row) => {
            const product = products.find((p) => p.id === row.product_id);
            const kind = row.kind && KIND_META[row.kind] ? row.kind : "waitlist";
            const kindMeta = KIND_META[kind];
            return (
              <Card key={row.id} className="p-4">
                <div className="flex items-start gap-3">
                  <BellRing className="w-5 h-5 text-[#A855F7] shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0 space-y-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-medium text-white truncate">{row.name}</p>
                        <span className={`inline-flex text-[10px] px-2 py-0.5 rounded-full ${kindMeta.badge}`}>{kindMeta.label}</span>
                        {product && <p className="text-xs text-[#8E8E93] truncate">{product.name}</p>}
                      </div>
                      <select value={row.status} onChange={(e) => void updateStatus(row, e.target.value)} className="field w-auto text-xs shrink-0">
                        <option value="waiting">Ожидает</option>
                        <option value="notified">Уведомлён</option>
                        <option value="done">Завершён</option>
                      </select>
                    </div>

                    <p className="text-sm text-[#8E8E93]">{row.desired || "Размер или цвет не указаны"}</p>
                    {row.note && <p className="text-xs text-[#8E8E93] whitespace-pre-wrap">{row.note}</p>}

                    <div className="pt-1">
                      {row.chat_id ? (
                        <button type="button" onClick={() => requestOpenChat(row.chat_id!)}
                          className="text-sm text-[#A855F7] underline">
                          Открыть чат в приложении
                        </button>
                      ) : row.contact && !row.contact.startsWith("http") ? (
                        <span className="text-sm text-[#8E8E93]">{row.contact}</span>
                      ) : (
                        <span className="text-sm text-[#8E8E93]">Чат не привязан</span>
                      )}
                    </div>
                  </div>
                  <button onClick={() => void remove(row)} aria-label="Удалить" title="Удалить" className="shrink-0">
                    <Trash2 className="w-4 h-4 text-[#48484A] hover:text-[#FF3B30]" />
                  </button>
                </div>
              </Card>
            );
          })}
        </div>
      ) : (
        <EmptyState icon={<BellRing className="w-10 h-10" />} text="Здесь будут покупатели, которым нужно сообщить о поступлении." />
      )}
    </div>
  );
}

export default WaitlistView;

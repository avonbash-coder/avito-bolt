import { useCallback, useEffect, useState } from "react";
import { BellRing, Plus, Trash2 } from "lucide-react";
import { supabase, type Product, type WaitlistRow } from "@/lib/db";
import { Button, Card, EmptyState, Loading, PageHeader } from "@/components/ui";

const AVITO_MESSENGER_URL = "https://www.avito.ru/profile/messenger";

function safeContactLink(contact: string): string | null {
  if (!contact) return null;
  // Старые записи хранят нерабочий /profile/messenger/chats/{id} — ведём в мессенджер.
  if (contact.includes("/profile/messenger/chats/")) return AVITO_MESSENGER_URL;
  return contact.startsWith("http") ? contact : null;
}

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
        subtitle="Покупатели, которым не хватило размера или расцветки. Когда товар появится, вы сможете связаться с ними."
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
            const link = safeContactLink(row.contact);
            return (
              <Card key={row.id} className="p-4">
                <div className="flex items-start gap-3">
                  <BellRing className="w-5 h-5 text-[#A855F7] shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0 space-y-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-medium text-white truncate">{row.name}</p>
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
                      {link ? (
                        <a href={link} target="_blank" rel="noreferrer" className="text-sm text-[#A855F7] underline">
                          Открыть мессенджер Авито
                        </a>
                      ) : row.contact ? (
                        <span className="text-sm text-[#8E8E93]">{row.contact}</span>
                      ) : (
                        <span className="text-sm text-[#8E8E93]">Контакт не указан</span>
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

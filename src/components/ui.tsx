import type { ReactNode } from "react";
import { Loader2 } from "lucide-react";

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: string; actions?: ReactNode }) {
  return <div className="flex flex-wrap items-start justify-between gap-4"><div><h2 className="text-2xl font-semibold tracking-tight text-white">{title}</h2>{subtitle && <p className="text-[#8E8E93] text-sm mt-1 max-w-2xl">{subtitle}</p>}</div>{actions && <div className="flex gap-2">{actions}</div>}</div>;
}
export function Loading() { return <div className="flex justify-center py-20 text-[#8E8E93]"><Loader2 className="w-6 h-6 animate-spin" /></div>; }
export function EmptyState({ icon, text }: { icon: ReactNode; text: string }) { return <div className="bg-[#1C1C1E] rounded-2xl py-16 px-6 flex flex-col items-center text-[#8E8E93] text-center"><div className="mb-3">{icon}</div><p className="text-sm">{text}</p></div>; }
export function Card({ children, className = "" }: { children: ReactNode; className?: string }) { return <div className={`bg-[#1C1C1E] rounded-2xl p-5 ${className}`}>{children}</div>; }
export function Button({ children, onClick, variant = "primary", disabled = false, type = "button", title, className = "" }: { children: ReactNode; onClick?: () => void; variant?: "primary" | "secondary" | "light" | "danger"; disabled?: boolean; type?: "button" | "submit"; title?: string; className?: string }) {
  const styles = {
    primary: "bg-[#A855F7] text-white hover:bg-[#9333EA]",
    secondary: "bg-[#2C2C2E] text-white hover:bg-[#3A3A3C]",
    light: "bg-[#2C2C2E] text-[#8E8E93] hover:text-white hover:bg-[#3A3A3C]",
    danger: "bg-[#3A1C1C] text-[#FF6B5E] hover:bg-[#4A2424]",
  };
  return <button type={type} title={title} onClick={onClick} disabled={disabled} className={`px-4 py-2 rounded-full text-sm font-medium transition-colors disabled:opacity-50 ${styles[variant]} ${className}`}>{children}</button>;
}
export function AiResultModal({ title, text, onClose }: { title: string; text: string | null; onClose: () => void }) { if (text === null) return null; return <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-50" onClick={onClose}><div className="bg-[#1C1C1E] rounded-2xl max-w-lg w-full p-6 max-h-[80vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}><h3 className="font-semibold text-lg mb-4 text-white">{title}</h3><div className="bg-[#2C2C2E] rounded-xl p-4 text-sm text-white whitespace-pre-wrap leading-relaxed">{text}</div><p className="text-[11px] text-[#8E8E93] mt-3">ИИ может ошибаться. Проверяйте важную информацию.</p><div className="flex gap-2 mt-4"><Button onClick={() => navigator.clipboard.writeText(text)}>Скопировать</Button><Button variant="secondary" onClick={onClose}>Закрыть</Button></div></div></div>; }
export function StatTile({ label, value, hint }: { label: string; value: string; hint?: string }) { return <div className="bg-[#1C1C1E] rounded-2xl p-4"><p className="text-xs text-[#8E8E93]">{label}</p><p className="text-xl font-semibold mt-1 text-white">{value}</p>{hint && <p className="text-xs text-[#8E8E93] mt-1">{hint}</p>}</div>; }

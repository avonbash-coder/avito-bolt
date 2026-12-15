import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { ImagePlus, Loader2, Sparkles, Wand2, X } from "lucide-react";
import { runAiTool, ApiError } from "@/lib/api";
import { AiResultModal, Button, Card, PageHeader } from "@/components/ui";

type Task = "photoAdvice" | "uniquify" | "headlines" | "analyzeListing";

const config: Record<Task, {
  title: string;
  subtitle: string;
  label: string;
  placeholder: string;
  fields: { key: string; label: string; placeholder: string }[];
}> = {
  photoAdvice: {
    title: "Уникализация фото",
    subtitle: "Прикрепите фото — ИИ разберёт именно его: фон, свет, ракурсы, что изменить. Или опишите товар словами.",
    label: "О товаре (необязательно, если есть фото)",
    placeholder: "Например: детские трусики для приучения к горшку, хлопок",
    fields: [],
  },
  uniquify: {
    title: "Уникализация текстов",
    subtitle: "ИИ перепишет объявление живым языком, сохранив факты и характеристики.",
    label: "Текст объявления",
    placeholder: "Вставьте текст объявления",
    fields: [],
  },
  headlines: {
    title: "Подбор заголовков",
    subtitle: "Подготовьте варианты заголовков из поисковых запросов и описания товара.",
    label: "Товар",
    placeholder: "Детские трусики для приучения к горшку",
    fields: [{ key: "queries", label: "Поисковые запросы", placeholder: "трусики для приучения к горшку\nмногоразовые трусики\nдетские трусики" }],
  },
  analyzeListing: {
    title: "Анализ объявлений",
    subtitle: "Разбор вашего текста и сравнение с конкурентами.",
    label: "Ваше объявление",
    placeholder: "Вставьте текст объявления",
    fields: [{ key: "competitors", label: "Объявления конкурентов", placeholder: "Вставьте тексты конкурентов, если есть" }],
  },
};

/** Сжимает фото до ≤1024px JPEG: фото с телефона весит 3–8 МБ —
 *  для запроса к ИИ это слишком много, после сжатия — 100–300 КБ. */
function shrinkImage(dataUrl: string, max = 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      let { width, height } = img;
      const k = Math.max(width, height) > max ? max / Math.max(width, height) : 1;
      width = Math.max(1, Math.round(width * k));
      height = Math.max(1, Math.round(height * k));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return reject(new Error("Браузер не смог обработать фото"));
      ctx.drawImage(img, 0, 0, width, height);
      resolve(canvas.toDataURL("image/jpeg", 0.85));
    };
    img.onerror = () => reject(new Error("Файл не похож на картинку"));
    img.src = dataUrl;
  });
}

function AiToolsView({ initialTask }: { initialTask: Task }) {
  const [task, setTask] = useState<Task>(initialTask);
  const [values, setValues] = useState<Record<string, string>>({});
  const [photo, setPhoto] = useState("");
  const [result, setResult] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const current = config[task];

  /** Выбор фото из галереи телефона: сжимаем и показываем превью. */
  async function onPickFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setError("Выберите файл-картинку (jpg, png, webp)");
      return;
    }
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error("Не удалось прочитать файл"));
        reader.readAsDataURL(file);
      });
      setPhoto(await shrinkImage(dataUrl));
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось загрузить фото");
    }
  }

  async function run() {
    const params: Record<string, unknown> = { ...values };
    if (task === "photoAdvice") {
      if (values.main?.trim()) {
        params.product = values.main;
        params.description = values.main;
      }
      if (photo) params.image = photo; // data:image/... — ИИ посмотрит на фото
    }
    if (task === "uniquify" || task === "analyzeListing") params.text = values.main;
    if (task === "headlines") params.product = values.main;
    setLoading(true);
    setError("");
    try {
      setResult((await runAiTool(task, params)).result);
    } catch (e) {
      setError(e instanceof ApiError
        ? `${e.message}${e.hint ? ` ${e.hint}` : ""}`
        : e instanceof Error ? e.message : "ИИ не смог выполнить задачу");
    } finally {
      setLoading(false);
    }
  }

  // Для «Уникализации фото» хватит ИЛИ фото, ИЛИ описания; остальным задачам нужен текст.
  const canRun = task === "photoAdvice" ? Boolean(photo || values.main?.trim()) : Boolean(values.main?.trim());

  return (
    <div className="space-y-6 max-w-4xl">
      <PageHeader title={current.title} subtitle={current.subtitle} />
      <div className="flex gap-2 flex-wrap">
        {(Object.keys(config) as Task[]).map((key) => (
          <button key={key} onClick={() => { setTask(key); setValues({}); setPhoto(""); setResult(null); setError(""); }}
            className={`px-3 py-2 rounded-full text-sm transition-colors ${task === key ? "bg-[#A855F7] text-white" : "bg-[#2C2C2E] text-[#8E8E93] hover:text-white"}`}>
            {config[key].title}
          </button>
        ))}
      </div>
      <Card className="space-y-4">
        <label className="block">
          <span className="label">{current.label}</span>
          <textarea value={values.main ?? ""} onChange={(e) => setValues({ ...values, main: e.target.value })} placeholder={current.placeholder} className="field min-h-36 mt-1" />
        </label>

        {/* Кнопка выбора фото — только для «Уникализации фото» */}
        {task === "photoAdvice" && (
          <div className="space-y-2">
            <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={onPickFile} />
            {photo ? (
              <div className="relative inline-block">
                <img src={photo} alt="Фото для уникализации" className="max-h-40 rounded-xl border border-[#2C2C2E]" />
                <button onClick={() => setPhoto("")} title="Убрать фото" aria-label="Убрать фото"
                  className="absolute top-2 right-2 bg-black/70 rounded-full p-1.5 text-white">
                  <X className="w-4 h-4" />
                </button>
              </div>
            ) : (
              <Button variant="secondary" onClick={() => fileRef.current?.click()}>
                <ImagePlus className="w-4 h-4 inline mr-2" />Прикрепить фото
              </Button>
            )}
            <p className="text-[11px] text-[#8E8E93]">
              Фото можно выбрать из галереи телефона или сделать снимок. Разбор фото идёт через модель
              glm-4.5v — она платная, но один разбор стоит копейки. Бесплатные текстовые модели фото не видят.
            </p>
          </div>
        )}

        {current.fields.map((field) => (
          <label key={field.key} className="block">
            <span className="label">{field.label}</span>
            <textarea value={values[field.key] ?? ""} onChange={(e) => setValues({ ...values, [field.key]: e.target.value })} placeholder={field.placeholder} className="field min-h-24 mt-1" />
          </label>
        ))}
        <Button variant="primary" onClick={run} disabled={loading || !canRun}>
          {loading ? <Loader2 className="w-4 h-4 inline mr-2 animate-spin" /> : <Wand2 className="w-4 h-4 inline mr-2" />}
          Запустить ИИ
        </Button>
        {error && <p className="text-sm text-[#FF6B5E] bg-[#3A1C1C] rounded-lg p-3">{error}</p>}
      </Card>
      <Card className="flex gap-3">
        <Sparkles className="w-5 h-5 text-[#A855F7] shrink-0" />
        <div>
          <p className="font-medium text-white">Как это использовать</p>
          <p className="text-sm text-[#8E8E93] mt-1">Результат можно отредактировать перед публикацией или отправкой покупателю.</p>
        </div>
      </Card>
      <AiResultModal title="Результат ИИ" text={result} onClose={() => setResult(null)} />
    </div>
  );
}

export default AiToolsView;

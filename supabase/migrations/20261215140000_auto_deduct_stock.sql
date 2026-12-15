/*
# Авто-списание склада при завершении заказа (Блок 1).

Что делает:
  1) orders.stock_deducted — флаг «товар уже списан по этому заказу».
     Идемпотентность: повторный перевод заказа в completed (или возврат
     статуса туда-обратно) НЕ списывает второй раз — триггер проверяет флаг.
  2) stock_movements.type: были 'arrival' и 'audit', добавлены
     'sale'  — продажа по завершённому заказу (пишет триггер, diff = -1);
     'writeoff' — зарезервировано под списание брака/порчи (пока вставок нет).
  3) Триггер orders_auto_deduct_stock (BEFORE INSERT OR UPDATE OF status):
     при переводе заказа в 'completed' ЛЮБЫМ путём (OrdersView, avito-sync,
     avito-api, будущее API) в ОДНОЙ транзакции:
       - ищет товар по названию (= orders.item_title, без учёта регистра,
         как раньше делал клиент);
       - уменьшает quantity первого варианта (ORDER BY created_at) на 1,
         но не ниже 0 (orders не хранят вариант — берём первый, как прежде);
       - пишет движение склада type='sale', qty=1, diff=-1 — всегда, даже
         если товар/вариант не найдены (product_id = null): у таблицы
         products нет колонки quantity, склад ведётся по вариантам;
       - ставит stock_deducted = true прямо в NEW (без второго UPDATE).

Возвраты не конфликтуют: «Вернуть на склад» в «Возвратах» добавляет +1
(arrival) и не трогает заказ; завершённый заказ (−1) + возврат (+1) = 0.
Отменённый до завершения заказ никогда не списывался — возврат по нему
добавляет +1 как и раньше (поведение «Возвратов» не менялось).

Безопасность: триггер НЕ SECURITY DEFINER — исполняется с правами роли,
выполнившей UPDATE/INSERT. anon/authenticated уже имеют GRANT SELECT/INSERT/
UPDATE (базовая миграция) и проходят RLS-политики public_all_* на products,
product_variants, stock_movements; service_role обходит RLS, как обычно.

Идемпотентность скрипта: повторный запуск безопасен (IF NOT EXISTS /
IF EXISTS / CREATE OR REPLACE / guarded ADD CONSTRAINT).
*/

-- 1. Флаг «склад списан по заказу»
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS stock_deducted boolean NOT NULL DEFAULT false;

-- 2. Расширяем CHECK типов движений склада: + 'sale', 'writeoff'
DO $$
DECLARE r record;
BEGIN
  -- снимаем любые существующие CHECK-констрейнты на колонку type
  -- (имя по умолчанию stock_movements_type_check, но снимаем и другие)
  FOR r IN
    SELECT conname FROM pg_constraint c
    WHERE c.conrelid = 'public.stock_movements'::regclass
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%type%'
  LOOP
    EXECUTE format('ALTER TABLE public.stock_movements DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'stock_movements_type_check'
      AND conrelid = 'public.stock_movements'::regclass
  ) THEN
    ALTER TABLE public.stock_movements
      ADD CONSTRAINT stock_movements_type_check
      CHECK (type IN ('arrival','audit','sale','writeoff'));
  END IF;
END
$$;

-- 3. Триггер авто-списания
CREATE OR REPLACE FUNCTION public.orders_auto_deduct_stock() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_product_id uuid;
  v_variant_id  uuid;
BEGIN
  IF NEW.status = 'completed'
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'completed')
     AND NOT COALESCE(NEW.stock_deducted, false) THEN

    -- товар по названию позиции заказа (как искал клиент OrdersView)
    SELECT p.id INTO v_product_id
      FROM public.products p
      WHERE lower(p.name) = lower(coalesce(NEW.item_title, ''))
      ORDER BY p.created_at
      LIMIT 1;

    IF v_product_id IS NOT NULL THEN
      -- заказы не хранят вариант: списываем первый вариант товара
      SELECT v.id INTO v_variant_id
        FROM public.product_variants v
        WHERE v.product_id = v_product_id
        ORDER BY v.created_at
        LIMIT 1;
      IF v_variant_id IS NOT NULL THEN
        UPDATE public.product_variants
          SET quantity = GREATEST(quantity - 1, 0)
          WHERE id = v_variant_id;
      END IF;
    END IF;

    -- движение пишем всегда: это журнал продаж (diff = -1)
    INSERT INTO public.stock_movements (product_id, variant_name, qty, type, diff)
      VALUES (v_product_id, coalesce(NEW.item_title, ''), 1, 'sale', -1);

    NEW.stock_deducted := true;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS orders_auto_deduct_stock ON public.orders;
CREATE TRIGGER orders_auto_deduct_stock
  BEFORE INSERT OR UPDATE OF status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.orders_auto_deduct_stock();

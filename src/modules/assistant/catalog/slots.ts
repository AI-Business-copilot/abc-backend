import { HttpError } from "../../../shared/http/http-error";
import { addDays } from "../../ai-insights/snapshot/build-snapshot";
import { PERIOD_OPTIONS, type Intent, type PeriodValue, type Raw, type Slots, type SlotSpec } from "./types";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PERIOD_DAYS = 183;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const dayCount = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
const shown = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const weekday = (iso: string) => (new Date(`${iso}T00:00:00Z`).getUTCDay() + 6) % 7;

function make(preset: string, from: string, to: string, label: string): PeriodValue {
  return { preset, from, to, days: dayCount(from, to), label };
}

/** Resolves a period name (or a custom range) to dates in the business time zone. Periods never reach into the future. */
export function resolvePeriod(preset: unknown, raw: Raw, today: string): PeriodValue {
  const monday = addDays(today, -weekday(today));
  switch (preset) {
    case "today": return make("today", today, today, "hôm nay");
    case "yesterday": return make("yesterday", addDays(today, -1), addDays(today, -1), "hôm qua");
    case "last_7_days": return make("last_7_days", addDays(today, -7), addDays(today, -1), "7 ngày qua");
    case "last_30_days": return make("last_30_days", addDays(today, -30), addDays(today, -1), "30 ngày qua");
    case "this_week": return make("this_week", monday, today, "tuần này");
    case "last_week": return make("last_week", addDays(monday, -7), addDays(monday, -1), "tuần trước");
    case "this_month": return make("this_month", `${today.slice(0, 8)}01`, today, "tháng này");
    case "last_month": {
      const end = addDays(`${today.slice(0, 8)}01`, -1);
      return make("last_month", `${end.slice(0, 8)}01`, end, "tháng trước");
    }
    case "custom": {
      const { from, to } = raw;
      if (typeof from !== "string" || typeof to !== "string" || !DAY.test(from) || !DAY.test(to) || to < from) throw new HttpError(400, "Khoảng thời gian không hợp lệ.");
      if (to > today) throw new HttpError(400, "Khoảng thời gian không được kéo dài sang tương lai.");
      if (dayCount(from, to) > MAX_PERIOD_DAYS) throw new HttpError(400, "Khoảng thời gian tối đa là 183 ngày.");
      return make("custom", from, to, from === to ? shown(from) : `${shown(from)} – ${shown(to)}`);
    }
    default: throw new HttpError(400, "Khoảng thời gian không được hỗ trợ.");
  }
}

const choice = <T extends string | number>(value: unknown, allowed: readonly T[], fallback: T, label: string): T => {
  if (value === undefined || value === null || value === "") return fallback;
  const found = allowed.find((candidate) => String(candidate) === String(value));
  if (found === undefined) throw new HttpError(400, `${label} không hợp lệ.`);
  return found;
};

/** Checks the values the user chose against what the intent asks for; anything missing falls back to the spec's default. */
export function resolveSlots(intent: Intent, raw: Raw, today: string): Slots {
  const slots: Slots = { topN: 5, horizon: 7, metric: "netRevenue", discount: 10, days: 30 };
  for (const spec of intent.slots) {
    const value = raw[spec.key];
    if (spec.key === "period") {
      const preset = value ?? spec.default ?? "last_7_days";
      if (!periodAllowed(spec, preset)) throw new HttpError(400, "Kỳ này không áp dụng cho câu hỏi đã chọn.");
      slots.period = resolvePeriod(preset, raw, today);
    }
    else if (spec.key === "item") {
      if (typeof value !== "string" || !UUID.test(value)) throw new HttpError(400, "Hãy chọn một mã hàng.");
      slots.item = value;
    } else if (spec.key === "topN") slots.topN = choice(value, [3, 5, 10, 20], Number(spec.default ?? 5), "Số dòng xếp hạng");
    else if (spec.key === "horizon") slots.horizon = choice(value, [7, 14, 28] as const, Number(spec.default ?? 7) as 7 | 14 | 28, "Số ngày dự báo");
    else if (spec.key === "metric") slots.metric = choice(value, ["netRevenue", "grossProfit", "unitsSold"] as const, (spec.default ?? "netRevenue") as Slots["metric"], "Chỉ số");
    else if (spec.key === "days") slots.days = choice(value, spec.options?.map((option) => Number(option.value)) ?? [7, 14, 30, 60], Number(spec.default ?? 30), "Số ngày");
    else if (spec.key === "discount") {
      const discount = value === undefined || value === "" ? Number(spec.default ?? 10) : Number(value);
      if (!Number.isFinite(discount) || discount < 1 || discount > 90) throw new HttpError(400, "Mức giảm giá phải từ 1% đến 90%.");
      slots.discount = Math.round(discount * 100) / 100;
    }
  }
  return slots;
}

/** The question as the owner would read it, with the chosen values filled in. */
export function fillQuestion(template: string, intent: Intent, slots: Slots, itemName?: string): string {
  const metricText = { netRevenue: "doanh thu", grossProfit: "lợi nhuận gộp", unitsSold: "số lượng bán" }[slots.metric];
  return template
    .replaceAll("{period}", slots.period?.label ?? "")
    .replaceAll("{item}", itemName ?? "sản phẩm đã chọn")
    .replaceAll("{topN}", String(slots.topN))
    .replaceAll("{horizon}", String(slots.horizon))
    .replaceAll("{metric}", metricText)
    .replaceAll("{discount}", String(slots.discount))
    .replaceAll("{days}", String(slots.days))
    .replace(/\s+/g, " ").replace(/\s+([?,.])/g, "$1").trim().replace(/^./u, (first) => first.toLocaleUpperCase("vi"));
}

/** The period input; `only` narrows the choices to the periods that make sense for the question (a custom range is always allowed). */
export const periodSpec = (label = "Kỳ", fallback = "last_7_days", only?: string[]): SlotSpec => ({
  key: "period", label, default: fallback, options: only ? PERIOD_OPTIONS.filter((option) => only.includes(option.value)) : PERIOD_OPTIONS,
});
/** Whether a period preset is offered by the question (a custom range always is). */
export const periodAllowed = (spec: SlotSpec | undefined, preset: unknown) => preset === "custom" || Boolean(spec?.options?.some((option) => option.value === preset));
/** How many of a ranking to show ("Top 5 sản phẩm"); only questions that rank things take it. */
export const rankSpec = (noun = "sản phẩm"): SlotSpec => ({ key: "topN", label: "Xếp hạng", default: "5", options: [3, 5, 10, 20].map((n) => ({ value: String(n), label: `Top ${n} ${noun}` })) });
/** Lists of things to act on show this many rows, most urgent first, with the total and a link to the full list. */
export const LIST_ROWS = 10;
/** Wages and most running costs are paid monthly, so a real profit over a few days would mislead. */
export const REAL_PROFIT_PERIODS = ["last_30_days", "this_month", "last_month"];
export const horizonSpec: SlotSpec = { key: "horizon", label: "Dự báo cho", default: "7", options: [7, 14, 28].map((n) => ({ value: String(n), label: `${n} ngày tới` })) };
export const itemSpec: SlotSpec = { key: "item", label: "Mã hàng", required: true };
export const metricSpec: SlotSpec = { key: "metric", label: "Theo", default: "netRevenue", options: [
  { value: "netRevenue", label: "Doanh thu" }, { value: "grossProfit", label: "Lợi nhuận gộp" }, { value: "unitsSold", label: "Số lượng bán" },
] };
export const daysSpec = (fallback: number, values: number[]): SlotSpec => ({ key: "days", label: "Trong vòng", default: String(fallback), options: values.map((n) => ({ value: String(n), label: `${n} ngày tới` })) });
export const discountSpec: SlotSpec = { key: "discount", label: "Mức giảm giá", default: "10", options: [5, 10, 15, 20, 30].map((n) => ({ value: String(n), label: `${n}%` })) };

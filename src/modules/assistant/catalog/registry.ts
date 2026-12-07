import { HttpError } from "../../../shared/http/http-error";
import { vietnamToday } from "../../../shared/dates/date-range";
import { lotIntents } from "./intents/lots";
import { moneyIntents } from "./intents/money";
import { productIntents } from "./intents/product";
import { salesIntents } from "./intents/sales";
import { variantName } from "./intents/shared";
import { stockIntents } from "./intents/stock";
import { todayIntents } from "./intents/today";
import { fillQuestion, resolveSlots, periodAllowed } from "./slots";
import { GROUPS, PERIOD_OPTIONS, type Answer, type FollowUp, type Intent, type Raw } from "./types";

/** Only the questions an owner needs most, in the order they are offered: what needs doing now first. */
export const INTENTS: Intent[] = [...todayIntents, ...salesIntents, ...stockIntents, ...lotIntents, ...moneyIntents, ...productIntents];
const BY_ID = new Map(INTENTS.map((intent) => [intent.id, intent]));

/**
 * Questions that were merged into another. Saved conversations keep their answers, and their follow-up buttons still
 * name the old question, so those still run: as the question that now answers them. Questions dropped without a
 * successor (data checks, where-is-it help) are not listed and are refused.
 */
export const RENAMED: Record<string, string> = {
  "sales.revenue": "sales.overview", "sales.profit": "sales.overview", "sales.compare": "sales.overview", "sales.orders": "sales.overview",
  "sales.by_category": "sales.overview", "sales.discounts": "sales.overview", "sales.payment_methods": "sales.overview", "sales.busy_hours": "sales.overview",
  "sales.slow_sellers": "sales.profit_drop", "sales.declining": "sales.profit_drop", "sales.growing": "sales.profit_drop",
  "sales.loss_making": "sales.low_margin", "sales.high_returns": "sales.low_margin",
  "inventory.low_stock": "stock.to_order", "inventory.out_of_stock": "stock.to_order", "purchasing.to_order": "stock.to_order",
  "inventory.overstock": "stock.tied_capital", "inventory.slow_moving": "stock.tied_capital", "inventory.value": "stock.tied_capital", "inventory.top_value": "stock.tied_capital",
  "purchasing.in_transit": "stock.pending_orders", "purchasing.late": "stock.pending_orders", "purchasing.drafts": "stock.pending_orders",
  "lots.expiring": "lots.to_handle", "lots.expired": "lots.to_handle", "lots.value_at_risk": "lots.to_handle", "lots.sell_through_risk": "lots.to_handle",
  "purchasing.supplier_debt": "money.supplier_debt", "purchasing.unpaid_receipts": "money.supplier_debt", "purchasing.spend": "money.purchase_spend",
  "inventory.item": "product.overview", "sales.item": "product.overview", "forecast.item": "product.overview", "purchasing.item_suggestion": "product.overview",
  "inventory.movements": "product.overview", "forecast.discount_scenario": "product.discount",
};

export const intentById = (id: unknown) => (typeof id === "string" ? BY_ID.get(RENAMED[id] ?? id) : undefined);
export const canRun = (intent: Intent, permissions: string[]) => intent.permissions.every((code) => permissions.includes(code));
export const allowedIntents = (permissions: string[]) => INTENTS.filter((intent) => canRun(intent, permissions));

/** What the screen needs to offer the questions this person may ask: grouped, with the inputs each question takes. */
export function publicCatalog(permissions: string[]) {
  const intents = allowedIntents(permissions);
  return {
    groups: GROUPS.filter((group) => intents.some((intent) => intent.group === group.id)),
    intents: intents.map((intent) => ({ id: intent.id, group: intent.group, title: intent.title, questions: intent.questions, slots: intent.slots })),
  };
}

const FOLLOW_PERIODS = ["today", "last_7_days", "last_30_days", "this_month", "last_month"];

/** At most three follow-ups: the answer's own first, then the same question for another period. */
const MAX_FOLLOW_UPS = 3;

function followUps(intent: Intent, raw: Raw, current: string | undefined, own: FollowUp[], permissions: string[]): FollowUp[] {
  // Only questions this person may ask are offered, and only with a period the question offers.
  const result: FollowUp[] = own.filter((entry) => {
    const target = intentById(entry.intent);
    if (!target || !canRun(target, permissions)) return false;
    const spec = target.slots.find((slot) => slot.key === "period");
    return entry.slots.period === undefined || periodAllowed(spec, entry.slots.period);
  });
  const { from: _from, to: _to, ...rest } = raw;
  if (intent.slots.some((slot) => slot.key === "period")) {
    const spec = intent.slots.find((slot) => slot.key === "period");
    for (const preset of FOLLOW_PERIODS.filter((value) => value !== current && periodAllowed(spec, value))) {
      if (result.length >= MAX_FOLLOW_UPS) break;
      result.push({ label: `Xem ${PERIOD_OPTIONS.find((option) => option.value === preset)!.label.toLocaleLowerCase("vi")}`, intent: intent.id, slots: { ...rest, period: preset } });
    }
  }
  return result.slice(0, MAX_FOLLOW_UPS);
}

/** Runs one question: checks the permission and the chosen values, computes the answer on the server and adds the shared parts. */
export async function ask(businessId: string, permissions: string[], intentId: unknown, raw: Raw, question?: unknown) {
  const intent = intentById(intentId);
  if (!intent) throw new HttpError(400, "Câu hỏi không được hỗ trợ.");
  if (!canRun(intent, permissions)) throw new HttpError(403, "Bạn không có quyền xem thông tin của câu hỏi này.");
  if (question !== undefined && (typeof question !== "string" || !question.trim() || question.trim().length > 500)) throw new HttpError(400, "Câu hỏi không hợp lệ hoặc quá dài.");
  const today = vietnamToday();
  const slots = resolveSlots(intent, raw, today);
  const name = slots.item ? (await variantName(businessId, slots.item)).label : undefined;
  const draft = await intent.run({ businessId, today, permissions }, slots);
  const answer: Answer = {
    version: 2, intent: intent.id, title: intent.title, ...draft,
    basis: { sources: draft.basis.sources, period: draft.basis.period, asOf: new Date().toISOString(), notes: draft.basis.notes ?? [] },
    followUps: followUps(intent, raw, slots.period?.preset, draft.followUps ?? [], permissions),
  };
  return { answer, question: typeof question === "string" ? question.trim() : fillQuestion(intent.questions[0], intent, slots, name), requiredPermissions: intent.permissions };
}

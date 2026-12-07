/** The groups in the order the owner reads them: what needs doing now first. */
export const GROUPS = [
  { id: "today", label: "Hôm nay" },
  { id: "sales", label: "Bán hàng" },
  { id: "stock", label: "Kho & nhập hàng" },
  { id: "lots", label: "Hạn dùng" },
  { id: "money", label: "Tiền & nhà cung cấp" },
  { id: "product", label: "Một sản phẩm" },
] as const;
export type GroupId = (typeof GROUPS)[number]["id"];

export type SlotKind = "period" | "item" | "topN" | "horizon" | "metric" | "discount" | "days";
export interface SlotOption { value: string; label: string }
export interface SlotSpec {
  key: SlotKind;
  label: string;
  required?: boolean;
  default?: string;
  options?: SlotOption[];
}

export type Raw = Record<string, unknown>;
export interface PeriodValue { from: string; to: string; days: number; label: string; preset: string }
export interface Slots {
  period?: PeriodValue;
  item?: string;
  topN: number;
  horizon: 7 | 14 | 28;
  metric: "netRevenue" | "grossProfit" | "unitsSold";
  discount: number;
  days: number;
}

/** `permissions` lets an answer leave out money figures the person may not see. */
export interface Ctx { businessId: string; today: string; permissions: string[] }

export type ColumnKind = "text" | "money" | "number" | "percent" | "date" | "change";
export interface Column { key: string; label: string; kind?: ColumnKind }
export type Cell = string | number | null;
export interface AnswerTable { columns: Column[]; rows: Array<Record<string, Cell>>; total: number; link?: { label: string; to: string } }
export interface Kpi { label: string; value: string; sub?: string; tone?: "good" | "bad" | "warn" }
export interface ChartPoint { label: string; value: number; compare?: number }
export interface AnswerChart { kind: "line" | "bars"; unit: "money" | "number"; title: string; points: ChartPoint[]; compareLabel?: string }
export interface Action { label: string; to: string }
export interface FollowUp { label: string; intent: string; slots: Raw }

export interface Answer {
  version: 2;
  intent: string;
  title: string;
  headline: string;
  tone: "good" | "warn" | "bad" | "info";
  kpis?: Kpi[];
  table?: AnswerTable;
  chart?: AnswerChart;
  basis: { sources: string[]; period?: string; asOf: string; notes: string[] };
  actions: Action[];
  followUps: FollowUp[];
  empty?: boolean;
}

/** What an intent returns; the framework adds the intent id, title, timestamp and generic follow-ups. */
export type Draft = Omit<Answer, "version" | "intent" | "title" | "basis" | "followUps"> & {
  basis: { sources: string[]; period?: string; notes?: string[] };
  followUps?: FollowUp[];
};

export interface Intent {
  id: string;
  group: GroupId;
  title: string;
  /** Natural ways to ask it. "{period}", "{item}", "{topN}"... are replaced by the chosen values. */
  questions: string[];
  slots: SlotSpec[];
  /** All of these are needed; money figures need finance.read. */
  permissions: string[];
  /** Extra words the free-text matcher should know about. */
  keywords?: string[];
  /** When to pick this question, for the AI that reads free text: one short line. */
  hint: string;
  run(ctx: Ctx, slots: Slots): Promise<Draft>;
}

export const PERIOD_OPTIONS: SlotOption[] = [
  { value: "today", label: "Hôm nay" },
  { value: "yesterday", label: "Hôm qua" },
  { value: "last_7_days", label: "7 ngày qua" },
  { value: "last_30_days", label: "30 ngày qua" },
  { value: "this_week", label: "Tuần này" },
  { value: "last_week", label: "Tuần trước" },
  { value: "this_month", label: "Tháng này" },
  { value: "last_month", label: "Tháng trước" },
];

ALTER TABLE "orders" ADD COLUMN "payos_order_code" VARCHAR(16), ADD COLUMN "payos_payment" JSONB;
CREATE UNIQUE INDEX "uq_orders_payos_code" ON "orders" ("payos_order_code");

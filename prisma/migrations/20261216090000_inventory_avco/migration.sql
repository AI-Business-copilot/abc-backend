ALTER TABLE vendor_return_items ALTER COLUMN unit_cost TYPE numeric(24,12);
ALTER TABLE product_variants ALTER COLUMN cost_price TYPE numeric(24,12);
ALTER TABLE inventory_ledger ALTER COLUMN unit_cost TYPE numeric(24,12);
ALTER TABLE order_items ALTER COLUMN unit_cost TYPE numeric(24,12);
ALTER TABLE scrap_orders ALTER COLUMN unit_cost TYPE numeric(24,12);
CREATE TABLE inventory_cost_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sequence bigserial NOT NULL, business_id uuid NOT NULL, variant_id uuid NOT NULL,
 quantity_before integer NOT NULL, quantity_changed integer NOT NULL, quantity_after integer NOT NULL,
 value_before numeric(24,2) NOT NULL, value_changed numeric(24,2) NOT NULL, value_after numeric(24,2) NOT NULL,
 cost_before numeric(24,12) NOT NULL, cost_after numeric(24,12) NOT NULL,
 reference_doc_type varchar(60) NOT NULL, reference_doc_id uuid NOT NULL, created_by uuid, reason text,
 created_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT inventory_cost_events_variant_fkey FOREIGN KEY (business_id,variant_id) REFERENCES product_variants(business_id,id) ON DELETE RESTRICT ON UPDATE CASCADE,
 CONSTRAINT inventory_cost_events_balanced CHECK (quantity_before + quantity_changed = quantity_after AND value_before + value_changed = value_after AND quantity_before >= 0 AND quantity_after >= 0 AND value_before >= 0 AND value_after >= 0 AND cost_before >= 0 AND cost_after >= 0 AND (quantity_after > 0 OR value_after = 0))
);
CREATE INDEX inventory_cost_events_business_id_variant_id_sequence_idx ON inventory_cost_events(business_id,variant_id,sequence);

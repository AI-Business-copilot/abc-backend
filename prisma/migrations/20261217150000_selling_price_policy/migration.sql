-- GA-07-PRICE: opt-in only; existing product, inventory and order prices are unchanged.
CREATE TABLE product_selling_price_policies (
  variant_id uuid PRIMARY KEY,
  business_id uuid NOT NULL,
  config jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL,
  updated_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT selling_price_policy_variant_fkey FOREIGN KEY (business_id, variant_id)
    REFERENCES product_variants(business_id, id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT selling_price_policy_tenant_variant_unique UNIQUE (business_id, variant_id),
  CONSTRAINT selling_price_policy_config_object CHECK (jsonb_typeof(config) = 'object')
);
CREATE TABLE product_selling_price_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sequence bigserial NOT NULL,
  business_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  source_type varchar(30) NOT NULL,
  source_id text NOT NULL,
  policy_version integer NOT NULL,
  policy jsonb NOT NULL,
  decision jsonb NOT NULL,
  expected_fingerprint varchar(64) NOT NULL,
  status varchar(20) NOT NULL CHECK (status IN ('CONFIGURED','PENDING','APPLIED','KEPT','BLOCKED')),
  created_by uuid,
  created_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_by uuid,
  reviewed_at timestamptz(6),
  CONSTRAINT selling_price_event_variant_fkey FOREIGN KEY (business_id, variant_id)
    REFERENCES product_variants(business_id, id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT selling_price_event_source_unique UNIQUE (business_id, variant_id, source_type, source_id)
);
CREATE INDEX selling_price_events_history_idx ON product_selling_price_events(business_id, variant_id, sequence DESC);
CREATE INDEX selling_price_events_pending_idx ON product_selling_price_events(business_id, variant_id, status);
ALTER TABLE product_selling_price_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_selling_price_events ENABLE ROW LEVEL SECURITY;
-- Access is through the authenticated backend; no direct client-table grants or policies.

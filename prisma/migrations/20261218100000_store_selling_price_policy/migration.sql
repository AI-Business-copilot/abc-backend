-- Opt-in store defaults. Existing SKU overrides, prices, stock and orders are untouched.
CREATE TABLE business_selling_price_policies (
  business_id uuid PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  config jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object'),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL,
  updated_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE business_selling_price_policies ENABLE ROW LEVEL SECURITY;
-- Authenticated backend access only, matching SKU price policy tables.

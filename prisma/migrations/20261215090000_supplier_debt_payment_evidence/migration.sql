-- No invented dates, recipients or external proof on historical payments.
ALTER TABLE purchase_receipts ADD CONSTRAINT uq_receipt_supplier_id UNIQUE (business_id, supplier_id, id);
CREATE TABLE supplier_payments (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL, supplier_id uuid NOT NULL, receipt_id uuid NOT NULL,
 payment_request_id uuid NOT NULL UNIQUE, amount decimal(14,2) NOT NULL CHECK(amount > 0),
 payment_method varchar(20) CHECK(payment_method IN ('CASH','BANK_TRANSFER')), paid_at timestamptz,
 payment_reference varchar(255), recipient varchar(255), bank_source varchar(255), evidence jsonb NOT NULL DEFAULT '[]',
 status varchar(20) NOT NULL DEFAULT 'POSTED' CHECK(status IN ('POSTED','REVERSED')), legacy boolean NOT NULL DEFAULT false,
 created_by uuid NOT NULL REFERENCES users(id), created_at timestamptz DEFAULT now(),
 cash_transaction_id uuid UNIQUE REFERENCES cash_transactions(id), cash_voucher_id uuid UNIQUE REFERENCES cash_vouchers(id),
 reversed_at timestamptz, reversed_by uuid REFERENCES users(id), reversal_reason varchar(1000),
 reversal_cash_transaction_id uuid UNIQUE REFERENCES cash_transactions(id),
 FOREIGN KEY(business_id,supplier_id) REFERENCES suppliers(business_id,id),
 FOREIGN KEY(business_id,supplier_id,receipt_id) REFERENCES purchase_receipts(business_id,supplier_id,id),
 CHECK(jsonb_typeof(evidence) = 'array'),
 CHECK((status = 'POSTED' AND reversed_at IS NULL AND reversed_by IS NULL AND reversal_reason IS NULL)
    OR (status = 'REVERSED' AND reversed_at IS NOT NULL AND reversed_by IS NOT NULL AND length(trim(reversal_reason)) > 0))
);
CREATE INDEX supplier_payments_business_id_receipt_id_created_at_idx ON supplier_payments(business_id,receipt_id,created_at);
INSERT INTO supplier_payments(id,business_id,supplier_id,receipt_id,payment_request_id,amount,payment_method,paid_at,payment_reference,recipient,created_by,created_at,cash_transaction_id,legacy)
SELECT c.id,c.business_id,r.supplier_id,r.id,coalesce(c.payment_request_id,c.id),c.amount,c.payment_method,c.paid_at,c.payment_reference,c.recipient_or_payer,c.created_by,c.created_at,c.id,true
FROM cash_transactions c JOIN purchase_receipts r ON r.id=c.ref_doc_id AND r.business_id=c.business_id
WHERE c.ref_doc_type='PURCHASE_RECEIPT' AND c.category='SUPPLIER_PAYMENT' AND c.transaction_type='OUT';

CREATE TABLE supplier_credit_transfers (
 id uuid PRIMARY KEY, business_id uuid NOT NULL, supplier_id uuid NOT NULL,
 source_receipt_id uuid NOT NULL, target_receipt_id uuid NOT NULL,
 amount decimal(14,2) NOT NULL CHECK(amount>0), reason varchar(1000) NOT NULL CHECK(length(trim(reason))>0),
 created_by uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(source_receipt_id<>target_receipt_id),
 FOREIGN KEY(business_id,supplier_id) REFERENCES suppliers(business_id,id),
 FOREIGN KEY(business_id,supplier_id,source_receipt_id) REFERENCES purchase_receipts(business_id,supplier_id,id),
 FOREIGN KEY(business_id,supplier_id,target_receipt_id) REFERENCES purchase_receipts(business_id,supplier_id,id)
);
CREATE INDEX supplier_credit_transfers_business_id_supplier_id_idx ON supplier_credit_transfers(business_id,supplier_id);
CREATE TABLE supplier_debt_audits (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),business_id uuid NOT NULL,supplier_id uuid NOT NULL,
 action varchar(50) NOT NULL,detail jsonb NOT NULL,created_by uuid NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(business_id,supplier_id) REFERENCES suppliers(business_id,id)
);
CREATE INDEX supplier_debt_audits_business_id_supplier_id_created_at_idx ON supplier_debt_audits(business_id,supplier_id,created_at);
-- Larger supplier payments have the same precision in the bank projection as in receipts.
ALTER TABLE cash_vouchers ALTER COLUMN amount TYPE decimal(14,2);
ALTER TABLE supplier_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_credit_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_debt_audits ENABLE ROW LEVEL SECURITY;
CREATE INDEX idx_vendor_returns_receipt_debt ON vendor_returns(business_id,receipt_id,status);
CREATE INDEX idx_receipt_supplier_statement ON purchase_receipts(business_id,supplier_id,status);

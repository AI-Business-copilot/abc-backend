-- F07: a fourth audit scope, "MANUAL", where the owner picks the rows to count by hand.
--
-- The scope of an audit decides which rows it covers. So far it could only be FULL_STORE,
-- CATEGORY or SHELF, all of which generate their rows from the stock itself. MANUAL lets the
-- owner name the products, the SKUs and the lot items they want counted, so an audit can cover
-- exactly the goods they chose.
--
-- The CHECK constraint on scope_type is rebuilt rather than added blindly, because a database
-- created before this migration may not have it and one created by hand may have an older
-- definition. Idempotent, so it can be re-run safely.

ALTER TABLE "stock_audits" DROP CONSTRAINT IF EXISTS "chk_audit_scope_type";

ALTER TABLE "stock_audits"
  ADD CONSTRAINT "chk_audit_scope_type"
    CHECK ("scope_type" IN ('FULL_STORE', 'CATEGORY', 'SHELF', 'MANUAL'));

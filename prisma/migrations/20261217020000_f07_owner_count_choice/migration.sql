-- F07: when the two counters of a row disagree, the owner picks which number is official.
-- resolved_count_source is FIRST_COUNTER or SECOND_COUNTER; resolved_count_user_id names the
-- author of the chosen number so the decision can be traced back to a person.
ALTER TABLE "stock_audit_items" ADD COLUMN "resolved_count_source" VARCHAR(20);
ALTER TABLE "stock_audit_items" ADD COLUMN "resolved_count_user_id" UUID;

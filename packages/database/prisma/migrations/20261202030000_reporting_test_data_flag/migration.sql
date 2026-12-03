-- Explicit provenance only: never infer test data from names, email or zero prices.
ALTER TABLE member_profiles ADD COLUMN is_test_data boolean NOT NULL DEFAULT false;
CREATE INDEX payment_records_confirmed_report_idx ON payment_records (confirmed_at) WHERE status IN ('PAID', 'REFUNDED');

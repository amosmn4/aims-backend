ALTER TABLE `payment_ledger_entries`
  ADD COLUMN `provider` VARCHAR(20) NOT NULL DEFAULT 'mpesa',
  ADD COLUMN `source` VARCHAR(20) NOT NULL DEFAULT 'water-paybill',
  ADD COLUMN `refunded_amount` DECIMAL(12, 2) NULL;
UPDATE `payment_ledger_entries`
  SET `provider` = JSON_UNQUOTE(JSON_EXTRACT(`snapshot`, '$.provider'))
  WHERE JSON_UNQUOTE(JSON_EXTRACT(`snapshot`, '$.provider')) IN ('mpesa', 'manual');
CREATE INDEX `payment_ledger_entries_source_provider_idx` ON `payment_ledger_entries`(`source`, `provider`);

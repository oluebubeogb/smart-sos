-- Smart SOS billing extras: overage mode, overage counters, warning notifications
ALTER TABLE clients ADD COLUMN IF NOT EXISTS overage_enabled boolean NOT NULL DEFAULT false;

ALTER TABLE packages ADD COLUMN IF NOT EXISTS overage_session_price numeric(10,2) NOT NULL DEFAULT 0.50;
ALTER TABLE packages ADD COLUMN IF NOT EXISTS overage_device_price numeric(10,2) NOT NULL DEFAULT 0.50;
ALTER TABLE packages ADD COLUMN IF NOT EXISTS overage_gb_price numeric(10,2) NOT NULL DEFAULT 2.00;

ALTER TABLE client_usage ADD COLUMN IF NOT EXISTS overage_sessions int NOT NULL DEFAULT 0;
ALTER TABLE client_usage ADD COLUMN IF NOT EXISTS overage_devices int NOT NULL DEFAULT 0;
ALTER TABLE client_usage ADD COLUMN IF NOT EXISTS overage_storage_bytes bigint NOT NULL DEFAULT 0;
ALTER TABLE client_usage ADD COLUMN IF NOT EXISTS overage_amount numeric(12,2) NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS billing_notifications (
  id           bigserial PRIMARY KEY,
  client_id    uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  period_start date NOT NULL,
  metric       text NOT NULL,
  threshold    int NOT NULL,
  channel      text NOT NULL,
  status       text NOT NULL DEFAULT 'sent',
  detail       text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, period_start, metric, threshold, channel)
);

CREATE INDEX IF NOT EXISTS billing_notifications_client ON billing_notifications(client_id, created_at DESC);

-- Existing migrated clients move to the Pro package.
UPDATE client_subscriptions SET package_id = (SELECT id FROM packages WHERE slug='pro')
WHERE notes = 'Aligned from existing usage during billing setup';

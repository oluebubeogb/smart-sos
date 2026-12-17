-- Smart SOS billing: packages, clients (billing entity), subscriptions, usage counters
CREATE TABLE IF NOT EXISTS packages (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                 text NOT NULL UNIQUE,
  slug                 text NOT NULL UNIQUE,
  price_monthly        numeric(10,2) NOT NULL DEFAULT 0,
  max_devices          int NOT NULL DEFAULT 50,
  max_sessions         int NOT NULL DEFAULT 100,
  max_storage_gb       numeric(8,2) NOT NULL DEFAULT 20,
  max_api_keys         int NOT NULL DEFAULT 1,
  max_concurrent       int NOT NULL DEFAULT 5,
  media_retention_days int NOT NULL DEFAULT 7,
  features             jsonb NOT NULL DEFAULT '{}',
  is_active            boolean NOT NULL DEFAULT true,
  created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS clients (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name            text NOT NULL,
  email           text NOT NULL UNIQUE,
  phone           text,
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','deleted')),
  notes           text,
  created_by      uuid REFERENCES admins(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE partner_keys ADD COLUMN IF NOT EXISTS client_id uuid REFERENCES clients(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS partner_keys_client ON partner_keys(client_id);

CREATE TABLE IF NOT EXISTS client_subscriptions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id       uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  package_id      uuid NOT NULL REFERENCES packages(id),
  start_date      date NOT NULL,
  end_date        date NOT NULL,
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired','cancelled','pending')),
  assigned_by     uuid REFERENCES admins(id),
  notes           text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS client_subs_client ON client_subscriptions(client_id, status);

CREATE TABLE IF NOT EXISTS client_usage (
  id              bigserial PRIMARY KEY,
  client_id       uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  period_start    date NOT NULL,
  period_end      date NOT NULL,
  sessions_count  int NOT NULL DEFAULT 0,
  devices_count   int NOT NULL DEFAULT 0,
  storage_bytes   bigint NOT NULL DEFAULT 0,
  concurrent_peak int NOT NULL DEFAULT 0,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, period_start)
);

CREATE INDEX IF NOT EXISTS client_usage_client ON client_usage(client_id, period_start DESC);

CREATE TABLE IF NOT EXISTS client_usage_daily (
  client_id       uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  day             date NOT NULL,
  sessions        int NOT NULL DEFAULT 0,
  storage_bytes   bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (client_id, day)
);

INSERT INTO packages (name, slug, price_monthly, max_devices, max_sessions, max_storage_gb, max_api_keys, max_concurrent, media_retention_days) VALUES
('Starter', 'starter', 79,   50,   100,  20,  1,  5,  7),
('Growth',  'growth',  249,  300,  500,  100, 3,  15, 30),
('Pro',     'pro',     599,  1500, 2000, 500, 10, 50, 90)
ON CONFLICT (slug) DO NOTHING;

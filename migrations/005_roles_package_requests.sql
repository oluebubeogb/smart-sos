-- Clear roles (superadmin, admin, client) + client package change requests
ALTER TABLE admins ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'admin';

DO $$ BEGIN
  ALTER TABLE admins ADD CONSTRAINT admins_role_check CHECK (role IN ('admin', 'client'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Admins that are linked as the login of a client account become client logins.
-- Clients auto-created during billing alignment for existing staff admins stay admin.
UPDATE admins a SET role = 'client'
WHERE a.role <> 'client'
  AND EXISTS (
    SELECT 1 FROM clients c
    WHERE c.created_by = a.id
      AND COALESCE(c.notes, '') <> 'Migrated from existing admin account'
      AND COALESCE(c.notes, '') NOT LIKE 'Created with first API key%'
      AND COALESCE(c.notes, '') NOT LIKE 'Auto-created from partner key%'
      AND COALESCE(c.notes, '') NOT LIKE 'Migrated from existing partner key%'
  );

CREATE TABLE IF NOT EXISTS package_requests (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id            uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  requested_by         uuid REFERENCES admins(id) ON DELETE SET NULL,
  current_package_id   uuid REFERENCES packages(id),
  requested_package_id uuid NOT NULL REFERENCES packages(id),
  request_type         text NOT NULL DEFAULT 'upgrade' CHECK (request_type IN ('upgrade', 'downgrade')),
  note                 text,
  status               text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  reviewed_by          uuid REFERENCES admins(id) ON DELETE SET NULL,
  reviewed_at          timestamptz,
  review_note          text,
  created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS package_requests_client ON package_requests(client_id, created_at DESC);
CREATE INDEX IF NOT EXISTS package_requests_status ON package_requests(status, created_at DESC);

-- Trials are 7 days now; shorten any open Starter trial that is longer.
UPDATE client_subscriptions SET end_date = start_date + 7
WHERE notes LIKE 'Starter trial%' AND end_date > start_date + 7;

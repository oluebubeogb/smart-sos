// Smart SOS — billing helpers: period math, active plan lookup, usage counters.
import * as db from "./db.js";

const pad = (n) => String(n).padStart(2, "0");

export function periodFor(d = new Date()) {
  const y = d.getFullYear(), m = d.getMonth();
  const last = new Date(y, m + 1, 0).getDate();
  return {
    period_start: `${y}-${pad(m + 1)}-01`,
    period_end: `${y}-${pad(m + 1)}-${pad(last)}`,
  };
}

export function dateStr(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function addDaysStr(s, days) {
  const d = new Date(s + "T00:00:00");
  d.setDate(d.getDate() + days);
  return dateStr(d);
}

// Active subscription + package limits for a client. Returns null when frozen.
export async function getClientLimits(clientId) {
  const r = await db.q(`SELECT s.id AS subscription_id, s.start_date::text AS start_date, s.end_date::text AS end_date,
      s.status AS subscription_status, s.notes AS subscription_notes,
      p.id AS package_id, p.name, p.slug, p.price_monthly, p.max_devices, p.max_sessions, p.max_storage_gb,
      p.max_api_keys, p.max_concurrent, p.media_retention_days, p.features,
      p.overage_session_price, p.overage_device_price, p.overage_gb_price
    FROM client_subscriptions s
    JOIN packages p ON p.id = s.package_id
    WHERE s.client_id = $1
      AND s.status IN ('active', 'pending')
      AND s.start_date <= CURRENT_DATE
      AND s.end_date >= CURRENT_DATE
    ORDER BY s.end_date DESC
    LIMIT 1`, [clientId]);
  const row = r.rows[0];
  if (!row) return null;
  const plan = {
    subscriptionId: row.subscription_id,
    startDate: row.start_date,
    endDate: row.end_date,
    status: row.subscription_status,
    notes: row.subscription_notes,
    package: {
      id: row.package_id,
      name: row.name,
      slug: row.slug,
      priceMonthly: Number(row.price_monthly),
      features: row.features || {},
    },
  };
  return {
    subscription: row,
    plan,
    limits: {
      maxDevices: row.max_devices,
      maxSessions: row.max_sessions,
      maxStorageGb: Number(row.max_storage_gb),
      maxApiKeys: row.max_api_keys,
      maxConcurrent: row.max_concurrent,
      retentionDays: row.media_retention_days,
      overageSessionPrice: Number(row.overage_session_price || 0),
      overageDevicePrice: Number(row.overage_device_price || 0),
      overageGbPrice: Number(row.overage_gb_price || 0),
    },
  };
}

// Storage is all saved media currently on disk for this client, not per month.
export async function getClientStorageBytes(clientId) {
  const r = await db.q(`SELECT COALESCE(sum(m.bytes),0)::bigint AS bytes FROM media_files m
    JOIN sessions s ON s.id=m.session_id JOIN partner_keys k ON k.id=s.key_id WHERE k.client_id=$1`, [clientId]);
  return Number(r.rows[0]?.bytes || 0);
}

export async function getCurrentMonthUsage(clientId) {
  const { period_start, period_end } = periodFor();
  const r = await db.q("SELECT * FROM client_usage WHERE client_id=$1 AND period_start=$2", [clientId, period_start]);
  const row = r.rows[0];
  return {
    period_start,
    period_end,
    sessions_count: row?.sessions_count ?? 0,
    devices_count: row?.devices_count ?? 0,
    storage_bytes: await getClientStorageBytes(clientId),
    concurrent_peak: row?.concurrent_peak ?? 0,
    overage_sessions: row?.overage_sessions ?? 0,
    overage_devices: row?.overage_devices ?? 0,
    overage_storage_bytes: Number(row?.overage_storage_bytes ?? 0),
    overage_amount: Number(row?.overage_amount ?? 0),
  };
}

// Atomic usage increment (+ daily chart row). Storage total is computed from media_files.
export async function incrementUsage(clientId, {
  sessions = 0, storageBytes = 0, devices = 0, concurrentPeak = 0,
  overageSessions = 0, overageDevices = 0, overageStorageBytes = 0, overageAmount = 0,
} = {}) {
  const { period_start, period_end } = periodFor();
  await db.q(`INSERT INTO client_usage
      (client_id, period_start, period_end, sessions_count, devices_count, storage_bytes, concurrent_peak,
       overage_sessions, overage_devices, overage_storage_bytes, overage_amount)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    ON CONFLICT (client_id, period_start)
    DO UPDATE SET
      sessions_count = client_usage.sessions_count + EXCLUDED.sessions_count,
      storage_bytes  = client_usage.storage_bytes  + EXCLUDED.storage_bytes,
      devices_count  = GREATEST(client_usage.devices_count, EXCLUDED.devices_count),
      concurrent_peak = GREATEST(client_usage.concurrent_peak, EXCLUDED.concurrent_peak),
      overage_sessions = client_usage.overage_sessions + EXCLUDED.overage_sessions,
      overage_devices = client_usage.overage_devices + EXCLUDED.overage_devices,
      overage_storage_bytes = client_usage.overage_storage_bytes + EXCLUDED.overage_storage_bytes,
      overage_amount = client_usage.overage_amount + EXCLUDED.overage_amount,
      updated_at     = now()`,
    [clientId, period_start, period_end, sessions, devices, storageBytes, concurrentPeak,
     overageSessions, overageDevices, overageStorageBytes, overageAmount]);
  if (sessions || storageBytes) {
    await db.q(`INSERT INTO client_usage_daily (client_id, day, sessions, storage_bytes)
      VALUES ($1, CURRENT_DATE, $2, $3)
      ON CONFLICT (client_id, day)
      DO UPDATE SET sessions = client_usage_daily.sessions + EXCLUDED.sessions,
        storage_bytes = client_usage_daily.storage_bytes + EXCLUDED.storage_bytes`,
      [clientId, sessions, storageBytes]);
  }
}

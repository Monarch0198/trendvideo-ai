-- Keep mixed D1 UTC timestamps and seconds losslessly as text.
CREATE FUNCTION unixepoch() RETURNS bigint LANGUAGE sql VOLATILE AS
  $$ SELECT floor(extract(epoch FROM clock_timestamp()))::bigint $$;

CREATE FUNCTION tv_epoch(v text) RETURNS bigint LANGUAGE plpgsql STRICT STABLE AS $$
BEGIN
  IF v ~ '^[0-9]{1,12}$' THEN
    IF v::bigint <= 253402300799 THEN RETURN v::bigint; END IF;
  ELSIF v ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})?$' THEN
    RETURN floor(extract(epoch FROM v::timestamptz))::bigint;
  END IF;
  RETURN NULL;
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow OR invalid_time_zone_displacement_value THEN
  RETURN NULL;
END $$;

CREATE FUNCTION datetime(base text, delta interval DEFAULT interval '0') RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT to_char((statement_timestamp() AT TIME ZONE 'UTC') + delta,'YYYY-MM-DD HH24:MI:SS')
  WHERE base='now'
$$;


CREATE TABLE users (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (unixepoch()::text),
  email TEXT);
CREATE UNIQUE INDEX idx_users_email ON users(email) WHERE email IS NOT NULL;

CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  amount_kopecks BIGINT NOT NULL CHECK (amount_kopecks > 0),
  status TEXT NOT NULL DEFAULT 'created',
  created_at TEXT NOT NULL DEFAULT (unixepoch()::text),
  updated_at TEXT NOT NULL DEFAULT (unixepoch()::text),
  email TEXT,
  video_mode TEXT NOT NULL DEFAULT 'standard',
  duration BIGINT,
  resolution TEXT,
  prompt TEXT,
  payment_provider TEXT,
  provider_payment_id TEXT,
  generation_task_id TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) );
CREATE INDEX idx_orders_user ON orders(user_id);

CREATE TABLE order_access_tokens (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  order_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (unixepoch()::text),
  used_at TEXT,
  FOREIGN KEY (order_id) REFERENCES orders(id) );
CREATE INDEX idx_access_tokens_order ON order_access_tokens(order_id);

CREATE TABLE payment_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (unixepoch()::text),
  UNIQUE(provider, provider_event_id) );

CREATE TABLE balance_transactions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  order_id TEXT,
  type TEXT NOT NULL CHECK ( type IN ('topup','purchase','refund') ),
  amount_kopecks BIGINT NOT NULL CHECK (amount_kopecks > 0),
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (unixepoch()::text),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (order_id) REFERENCES orders(id) );
CREATE INDEX idx_transactions_user ON balance_transactions(user_id);

CREATE TABLE balances (
  user_id TEXT PRIMARY KEY,
  amount_kopecks BIGINT NOT NULL DEFAULT 0 CHECK (amount_kopecks >= 0),
  updated_at TEXT NOT NULL DEFAULT (unixepoch()::text),
  FOREIGN KEY (user_id) REFERENCES users(id) );

CREATE TABLE order_recovery_codes (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts BIGINT NOT NULL DEFAULT 0,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (unixepoch()::text),
  FOREIGN KEY (order_id) REFERENCES orders(id) );
CREATE INDEX idx_recovery_codes_order ON order_recovery_codes(order_id);

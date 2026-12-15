CREATE TABLE users ( id TEXT PRIMARY KEY, created_at INTEGER NOT NULL DEFAULT (unixepoch()) , email TEXT);
CREATE UNIQUE INDEX idx_users_email ON users(email) WHERE email IS NOT NULL;
CREATE TABLE orders ( id TEXT PRIMARY KEY, user_id TEXT NOT NULL, amount_kopecks INTEGER NOT NULL CHECK (amount_kopecks > 0), status TEXT NOT NULL DEFAULT 'created', created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()), email TEXT, video_mode TEXT NOT NULL DEFAULT 'standard', duration INTEGER, resolution TEXT, prompt TEXT, payment_provider TEXT, provider_payment_id TEXT, generation_task_id TEXT, FOREIGN KEY (user_id) REFERENCES users(id) );
CREATE INDEX idx_orders_user ON orders(user_id);
CREATE TABLE order_access_tokens ( id TEXT PRIMARY KEY, order_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()), used_at INTEGER, FOREIGN KEY (order_id) REFERENCES orders(id) );
CREATE INDEX idx_access_tokens_order ON order_access_tokens(order_id);
CREATE TABLE payment_events ( id TEXT PRIMARY KEY, provider TEXT NOT NULL, provider_event_id TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()), UNIQUE(provider, provider_event_id) );

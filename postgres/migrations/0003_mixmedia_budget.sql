-- MixMedia provider account only. The client wallet tables are unrelated.
-- All USD amounts are integer ten-thousandths. No fresh reading = no live checkout.
CREATE TABLE mixmedia_state (
  id BIGINT PRIMARY KEY CHECK(id=1),
  balance_u BIGINT CHECK(balance_u >= 0),
  buffer_u BIGINT CHECK(buffer_u >= 0),
  observed_at BIGINT,
  poll_owner TEXT,
  poll_until BIGINT NOT NULL DEFAULT 0,
  alert_band TEXT NOT NULL DEFAULT 'normal',
  alert_retry_at BIGINT NOT NULL DEFAULT 0,
  retry_band TEXT
);
INSERT INTO mixmedia_state(id) VALUES (1);
CREATE TABLE mixmedia_holds (
  order_id TEXT PRIMARY KEY NOT NULL REFERENCES orders(id),
  cost_u BIGINT CHECK(cost_u > 0),
  settled_at BIGINT
);
CREATE INDEX mixmedia_unsettled ON mixmedia_holds(settled_at);
-- seedance-1.0-pro-fast and seedance-2.0-fast USD rates per second.
-- Round each job up to 0.001 USD. NULL cost means manual verification.
CREATE VIEW mixmedia_costs AS
  SELECT id, CASE WHEN duration IN (5,8,10,12) AND resolution IN ('480p','720p')
    THEN ((duration * CASE
      WHEN video_mode='custom' THEN CASE resolution WHEN '480p' THEN 620 ELSE 1310 END
      WHEN video_mode IN ('standard','animate') THEN CASE resolution WHEN '480p' THEN 120 ELSE 260 END
    END + 9) / 10) * 10 END AS cost_u
  FROM orders WHERE payment_provider='robokassa';
INSERT INTO mixmedia_holds(order_id,cost_u)
SELECT c.id,c.cost_u FROM mixmedia_costs c JOIN orders o ON o.id=c.id
WHERE o.status IN ('created','paid','generating');
-- Keep the hold until a reading begun at least 60 s after settlement.
CREATE VIEW mixmedia_budget AS
  SELECT s.*, (SELECT CASE WHEN count(*)=count(cost_u) THEN coalesce(sum(cost_u),0) END
    FROM mixmedia_holds h WHERE h.settled_at IS NULL OR h.settled_at+60 > s.observed_at) AS held_u
  FROM mixmedia_state s;

-- Serialise budget decisions on the account row. A separate volatile
-- statement after waiting sees committed holds under READ COMMITTED.
-- Reject transactions with a pinned snapshot rather than reading a stale
-- total after a competing reservation. The adapter explicitly uses this level.
CREATE FUNCTION tv_lock_budget() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'MIXMEDIA_UNAVAILABLE';
  END IF;
  PERFORM 1 FROM mixmedia_state WHERE id=1 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'MIXMEDIA_UNAVAILABLE'; END IF;
END $$;

CREATE FUNCTION tv_hold() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM tv_lock_budget();
  INSERT INTO mixmedia_holds(order_id,cost_u)
    SELECT id,cost_u FROM mixmedia_costs WHERE id=NEW.id
    ON CONFLICT(order_id) DO UPDATE SET settled_at=NULL
      WHERE mixmedia_holds.settled_at IS NOT NULL;
  IF NEW.status='created' AND NOT EXISTS (
    SELECT 1 FROM mixmedia_budget WHERE id=1
      AND observed_at BETWEEN unixepoch()-120 AND unixepoch()
      AND balance_u-buffer_u >= held_u
  ) THEN RAISE EXCEPTION 'MIXMEDIA_UNAVAILABLE'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER mixmedia_reserve AFTER INSERT ON orders FOR EACH ROW
  WHEN (NEW.payment_provider='robokassa' AND NEW.status IN ('created','paid','generating'))
  EXECUTE FUNCTION tv_hold();
CREATE TRIGGER mixmedia_keep_hold AFTER UPDATE OF status ON orders FOR EACH ROW
  WHEN (NEW.payment_provider='robokassa' AND NEW.status IN ('paid','generating'))
  EXECUTE FUNCTION tv_hold();

CREATE FUNCTION tv_settle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM tv_lock_budget();
  UPDATE mixmedia_holds SET settled_at=unixepoch() WHERE order_id=NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER mixmedia_settle AFTER UPDATE OF status ON orders FOR EACH ROW
  WHEN (NEW.status IN ('completed','failed') AND OLD.status='generating'
    AND NEW.generation_task_id IS NOT NULL AND NEW.generation_task_id<>'')
  EXECUTE FUNCTION tv_settle();

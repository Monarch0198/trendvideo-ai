-- Apply once after 0003, with checkout and scheduled jobs stopped.
DROP VIEW mixmedia_costs;
-- Rates in 0.00001 USD. Round the whole task up to mills, then convert to 0.0001 USD.
CREATE VIEW mixmedia_costs AS
 SELECT id, CASE WHEN resolution IN ('480p','720p') THEN
   ((duration * CASE
     WHEN video_mode='custom' AND duration IN (5,8,10,12,15)
       THEN CASE resolution WHEN '480p' THEN 6195 ELSE 13020 END
     WHEN video_mode IN ('standard','animate') AND duration IN (5,8,10,12)
       THEN CASE resolution WHEN '480p' THEN 1144 ELSE 2600 END
   END + 99) / 100) * 10 END AS cost_u
 FROM orders WHERE payment_provider='robokassa';
UPDATE mixmedia_holds SET cost_u=(SELECT cost_u FROM mixmedia_costs WHERE id=order_id)
WHERE settled_at IS NULL;
ALTER TABLE mixmedia_state ADD COLUMN rub_u BIGINT;
ALTER TABLE mixmedia_state ADD COLUMN config_id TEXT;
-- PostgreSQL binds s.* when creating a view. Include new config and RUB columns.
DROP VIEW mixmedia_budget;
CREATE VIEW mixmedia_budget AS
  SELECT s.*, (SELECT CASE WHEN count(*)=count(cost_u) THEN coalesce(sum(cost_u),0) END
    FROM mixmedia_holds h WHERE h.settled_at IS NULL OR h.settled_at+60 > s.observed_at) AS held_u
  FROM mixmedia_state s;
UPDATE mixmedia_state SET observed_at=NULL,balance_u=NULL,buffer_u=NULL;
CREATE TABLE mm_slots(kind TEXT NOT NULL, at_s BIGINT NOT NULL DEFAULT (unixepoch()));
CREATE INDEX mm_slot_window ON mm_slots(kind,at_s);
CREATE TABLE mm_pause(kind TEXT PRIMARY KEY, until_s BIGINT NOT NULL);
CREATE TABLE mm_queue(
 attempt TEXT PRIMARY KEY, order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
 expires BIGINT NOT NULL DEFAULT (unixepoch()+1200), due BIGINT NOT NULL DEFAULT 0,
 owner TEXT, lease BIGINT NOT NULL DEFAULT 0
);
CREATE INDEX mm_due ON mm_queue(due,lease);
CREATE TABLE mm_parts(
 attempt TEXT NOT NULL REFERENCES mm_queue(attempt) ON DELETE CASCADE,
 part BIGINT NOT NULL, ciphertext TEXT NOT NULL,
 PRIMARY KEY(attempt,part)
);
CREATE TABLE mm_tasks(
 task TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
 attempt TEXT UNIQUE, next_check BIGINT NOT NULL DEFAULT 0, refund_verified BIGINT,
 technical_ticket TEXT, retry_attempt TEXT UNIQUE, retry_cost_u BIGINT,
 failed_at BIGINT, webhook_at BIGINT
);
CREATE INDEX mm_tasks_due ON mm_tasks(next_check);
CREATE INDEX mm_tasks_order ON mm_tasks(order_id);
INSERT INTO mm_tasks(task,order_id,attempt)
 SELECT generation_task_id,id,generation_attempt_id FROM orders
 WHERE generation_task_id IS NOT NULL AND generation_task_id<>'';
CREATE UNIQUE INDEX mm_one_retry ON mm_tasks(order_id) WHERE retry_attempt IS NOT NULL;

CREATE FUNCTION tv_purge() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM mm_queue WHERE attempt=OLD.generation_attempt_id;
  RETURN NEW;
END $$;
CREATE TRIGGER mm_purge AFTER UPDATE OF generation_phase ON orders FOR EACH ROW
  WHEN (OLD.generation_phase='preparing' AND NEW.generation_phase IS DISTINCT FROM 'preparing')
  EXECUTE FUNCTION tv_purge();

CREATE FUNCTION tv_link() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO mm_tasks(task,order_id,attempt) VALUES(NEW.generation_task_id,NEW.id,NEW.generation_attempt_id);
  RETURN NEW;
END $$;
CREATE TRIGGER mm_link AFTER UPDATE OF generation_task_id ON orders FOR EACH ROW
  WHEN (NEW.generation_task_id IS NOT NULL AND NEW.generation_task_id<>''
        AND NEW.generation_task_id IS DISTINCT FROM OLD.generation_task_id)
  EXECUTE FUNCTION tv_link();

CREATE FUNCTION tv_retry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM tv_lock_budget();
  PERFORM 1 FROM mm_tasks t JOIN mixmedia_holds h ON h.order_id=t.order_id
    JOIN mixmedia_budget b ON b.id=1
    WHERE t.order_id=OLD.id AND t.task=OLD.generation_task_id AND t.refund_verified IS NOT NULL
      AND length(btrim(t.technical_ticket,chr(9)||chr(10)||chr(11)||chr(12)||chr(13)||chr(32)||chr(160)))>0
      AND t.retry_attempt IS NULL AND NEW.generation_attempt_id IS NOT NULL
      AND b.observed_at BETWEEN unixepoch()-120 AND unixepoch()
      AND b.observed_at>=h.settled_at+60 AND b.balance_u-b.buffer_u-b.held_u>=h.cost_u
    FOR UPDATE OF t,h;
  IF NOT FOUND THEN RAISE EXCEPTION 'MIXMEDIA_UNAVAILABLE'; END IF;
  UPDATE mm_tasks SET retry_attempt=NEW.generation_attempt_id,
    retry_cost_u=(SELECT cost_u FROM mixmedia_holds WHERE order_id=OLD.id)
    WHERE task=OLD.generation_task_id;
  RETURN NEW;
END $$;
CREATE TRIGGER mm_retry BEFORE UPDATE OF status ON orders FOR EACH ROW
  WHEN (OLD.status='failed' AND NEW.status='generating') EXECUTE FUNCTION tv_retry();

CREATE FUNCTION tv_failure() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE mm_tasks SET failed_at=unixepoch() WHERE task=NEW.generation_task_id AND order_id=NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER mm_failure AFTER UPDATE OF status ON orders FOR EACH ROW
  WHEN (OLD.status='generating' AND NEW.status='failed') EXECUTE FUNCTION tv_failure();

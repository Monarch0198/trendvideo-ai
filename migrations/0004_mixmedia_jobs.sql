-- Apply once after 0003, with checkout and scheduled jobs stopped.
DROP VIEW mixmedia_costs;
-- statement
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
-- statement
UPDATE mixmedia_holds SET cost_u=(SELECT cost_u FROM mixmedia_costs WHERE id=order_id)
WHERE settled_at IS NULL;
-- statement
ALTER TABLE mixmedia_state ADD COLUMN rub_u INTEGER;
-- statement
ALTER TABLE mixmedia_state ADD COLUMN config_id TEXT;
-- statement
UPDATE mixmedia_state SET observed_at=NULL,balance_u=NULL,buffer_u=NULL;
-- statement
CREATE TABLE mm_slots(kind TEXT NOT NULL, at_s INTEGER NOT NULL DEFAULT (unixepoch()));
-- statement
CREATE INDEX mm_slot_window ON mm_slots(kind,at_s);
-- statement
CREATE TABLE mm_pause(kind TEXT PRIMARY KEY, until_s INTEGER NOT NULL);
-- statement
CREATE TABLE mm_queue(
 attempt TEXT PRIMARY KEY, order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
 expires INTEGER NOT NULL DEFAULT (unixepoch()+1200), due INTEGER NOT NULL DEFAULT 0,
 owner TEXT, lease INTEGER NOT NULL DEFAULT 0
);
-- statement
CREATE INDEX mm_due ON mm_queue(due,lease);
-- statement
CREATE TABLE mm_parts(
 attempt TEXT NOT NULL REFERENCES mm_queue(attempt) ON DELETE CASCADE,
 part INTEGER NOT NULL, ciphertext TEXT NOT NULL,
 PRIMARY KEY(attempt,part)
);
-- statement
-- Staged data is useless after leaving preparing. Includes manual release.
CREATE TRIGGER mm_purge AFTER UPDATE OF generation_phase ON orders
WHEN OLD.generation_phase='preparing' AND NEW.generation_phase IS NOT 'preparing'
BEGIN
 DELETE FROM mm_queue WHERE attempt=OLD.generation_attempt_id;
END;
-- statement
CREATE TABLE mm_tasks(
 task TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
 attempt TEXT UNIQUE, next_check INTEGER NOT NULL DEFAULT 0, refund_verified INTEGER,
 technical_ticket TEXT, retry_attempt TEXT UNIQUE, retry_cost_u INTEGER,
 failed_at INTEGER, webhook_at INTEGER
);
-- statement
CREATE INDEX mm_tasks_due ON mm_tasks(next_check);
-- statement
CREATE INDEX mm_tasks_order ON mm_tasks(order_id);
-- statement
INSERT INTO mm_tasks(task,order_id,attempt)
 SELECT generation_task_id,id,generation_attempt_id FROM orders
 WHERE generation_task_id IS NOT NULL AND generation_task_id<>'';
-- statement
-- Keep the old task binding even after the one permitted retry.
CREATE TRIGGER mm_link AFTER UPDATE OF generation_task_id ON orders
WHEN NEW.generation_task_id IS NOT NULL AND NEW.generation_task_id<>'' AND NEW.generation_task_id IS NOT OLD.generation_task_id
BEGIN
 INSERT INTO mm_tasks(task,order_id,attempt) VALUES(NEW.generation_task_id,NEW.id,NEW.generation_attempt_id);
END;
-- statement
CREATE UNIQUE INDEX mm_one_retry ON mm_tasks(order_id) WHERE retry_attempt IS NOT NULL;
-- statement
-- BEFORE checks the pre-transition budget including all other obligations.
CREATE TRIGGER mm_retry BEFORE UPDATE OF status ON orders
WHEN OLD.status='failed' AND NEW.status='generating'
BEGIN
 SELECT RAISE(ABORT,'MIXMEDIA_UNAVAILABLE') WHERE NOT EXISTS (
   SELECT 1 FROM mm_tasks t JOIN mixmedia_holds h ON h.order_id=t.order_id
     JOIN mixmedia_budget b ON b.id=1
   WHERE t.order_id=OLD.id AND t.task=OLD.generation_task_id AND t.refund_verified IS NOT NULL
     AND length(t.technical_ticket)>0 AND t.retry_attempt IS NULL
     AND b.observed_at BETWEEN unixepoch()-120 AND unixepoch()
     AND b.observed_at>=h.settled_at+60 AND b.balance_u-b.buffer_u-b.held_u>=h.cost_u
 );
 UPDATE mm_tasks SET retry_attempt=NEW.generation_attempt_id,
   retry_cost_u=(SELECT cost_u FROM mixmedia_holds WHERE order_id=OLD.id)
   WHERE task=OLD.generation_task_id;
END;

-- statement
-- Check late refunds without refreshing the original failure timestamp.
CREATE TRIGGER mm_failure AFTER UPDATE OF status ON orders
WHEN OLD.status='generating' AND NEW.status='failed'
BEGIN
 UPDATE mm_tasks SET failed_at=unixepoch() WHERE task=NEW.generation_task_id AND order_id=NEW.id;
END;

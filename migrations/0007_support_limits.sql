-- Apply once after 0006. No existing records modified.
CREATE TABLE support_attempts (
  at_s INTEGER NOT NULL DEFAULT (unixepoch()),
  ip_key TEXT NOT NULL,
  email_key TEXT NOT NULL
);
-- statement
CREATE INDEX support_attempts_time ON support_attempts(at_s);
-- statement
CREATE INDEX support_attempts_ip ON support_attempts(ip_key,at_s);
-- statement
CREATE INDEX support_attempts_email ON support_attempts(email_key,at_s);

-- Stop on duplicate nonempty invoices and reconcile them before retrying.
-- Robokassa callbacks look up InvId across BOTH test and live orders.
CREATE UNIQUE INDEX orders_distinct_invoice ON orders(provider_payment_id) WHERE provider_payment_id IS NOT NULL AND provider_payment_id <> '';

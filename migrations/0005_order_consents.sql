-- Record explicit separate acceptance for new live invoices only; never backfill historic orders.
CREATE TABLE order_consents (
  order_id TEXT PRIMARY KEY NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  document_version TEXT NOT NULL CHECK (length(document_version) = 122),
  purpose TEXT NOT NULL CHECK (purpose = 'video_order'),
  accepted_at INTEGER NOT NULL CHECK (accepted_at > 0),
  offer_accepted INTEGER NOT NULL CHECK (offer_accepted = 1),
  data_accepted INTEGER NOT NULL CHECK (data_accepted = 1)
);

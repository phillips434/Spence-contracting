-- Sandbox only. Apply to an isolated test database, never the customer database.
CREATE TABLE IF NOT EXISTS stripe_sandbox_accounts (
  company_id uuid PRIMARY KEY REFERENCES companies(id),
  owner_uid text UNIQUE NOT NULL REFERENCES users(firebase_uid),
  customer_id text UNIQUE NOT NULL,
  checkout_id text,
  subscription_id text,
  last_status text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

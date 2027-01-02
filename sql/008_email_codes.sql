-- RocksCart: codes that prove a customer's email address, version 1.
BEGIN;
SET LOCAL search_path = rockscart, public;
CREATE TABLE email_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts ON DELETE CASCADE,
  email text NOT NULL,
  code_digest text NOT NULL, -- Keyed HMAC; never plaintext or an unkeyed short-code hash.
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  expires_at timestamptz NOT NULL, consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), CHECK (expires_at > created_at)
);
CREATE INDEX email_challenges_by_account ON email_challenges(account_id, created_at DESC);
CREATE INDEX email_challenges_by_email ON email_challenges(email, created_at DESC);
REVOKE ALL ON email_challenges FROM PUBLIC;
COMMIT;

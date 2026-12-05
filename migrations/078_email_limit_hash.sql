-- ONE INBOX, MANY SPELLINGS (review M7, December 2026;
-- src/domain/accounts.ts canonicalEmail).
--
-- The per-address code limits counted the exact address, so ann+1@, ann+2@
-- and a.nn@gmail.com were three addresses to the limits and one inbox to the
-- person receiving the codes. limit_hash is the hash of the address with any
-- +tag removed (and, for Gmail, the dots), and the limits count on it. Rows
-- written before this column fall back to their exact hash.
ALTER TABLE email_verifications ADD COLUMN IF NOT EXISTS limit_hash text;
CREATE INDEX IF NOT EXISTS email_verifications_limit_idx
  ON email_verifications (limit_hash, created_at) WHERE limit_hash IS NOT NULL;

-- MONEY ONE WAY ON A TRADE (the trades design, phase P3; Lachlan, 14 November
-- 2026; src/domain/trades.ts).
--
-- A trade was things for things and nothing else, and migration 075 kept the
-- three money columns empty with trade_proposals_no_cash_yet. Now a trade can
-- carry a sum of money one way on top of its things: "my two for your one, and
-- I add $20". The proposer's human gives the figure, sees it on their own page
-- and sends it with their own press; the other human sees it, and which way it
-- goes, on theirs before they accept. The record both are sent says how much,
-- in what currency and who pays whom.
--
-- The switchboard holds none of it. The two people pay each other however
-- they arrange, and there is no settle step for a top-up.
--
-- 1. The money may now be there. All three columns together or none, as
--    before (trade_proposals_cash_together is kept as it stands).
ALTER TABLE trade_proposals DROP CONSTRAINT IF EXISTS trade_proposals_no_cash_yet;

-- 2. What money there is: more than nothing, a three-letter currency, and paid
--    by one of the two people the trade is between. proposer_account and
--    recipient_account are the two people of the pairing (the code puts them
--    there, src/domain/trades.ts proposeTrade), so naming one of those two
--    here holds cash_from to the pairing without a check across tables.
ALTER TABLE trade_proposals DROP CONSTRAINT IF EXISTS trade_proposals_cash_sane;
ALTER TABLE trade_proposals ADD CONSTRAINT trade_proposals_cash_sane CHECK (
  cash_amount IS NULL
  OR (
    cash_amount > 0
    AND cash_ccy ~ '^[A-Z]{3}$'
    AND (cash_from = proposer_account OR cash_from = recipient_account)
  )
);

COMMENT ON TABLE trade_proposals IS
  'Things for things between the two people of one pairing, with money one way on top where the proposer''s human gave a figure. Drafted by an assistant, sent by the proposer''s press, accepted by the other human''s press (src/domain/trades.ts). The switchboard holds no money: the two pay each other.';

-- A REFUSED MESSAGE THE GROOMING CHECK FLAGGED KEEPS ITS WORDS (review L10;
-- Lachlan, 4 December 2026; src/intake/pipe.ts READ_AFTER_REFUSAL).
--
-- A message turned back for a phone number or a figure kept nothing, so "text
-- me on 04..." sent to a young person left no trace. The grooming check now
-- reads those messages too, and only when it flags one are the words kept,
-- sealed to the safety key like every other ledger body. Every other refusal
-- still holds nothing, and the constraint says exactly that.
ALTER TABLE ledger_entries DROP CONSTRAINT IF EXISTS ledger_entries_refused_holds_nothing;
ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_refused_holds_nothing CHECK (
  outcome <> 'refuse'
  OR body_enc IS NULL
  OR checks @> '[{"name": "messageSafety", "outcome": "hold", "reason_code": "safety-review"}]'::jsonb
);
COMMENT ON TABLE ledger_entries IS
  'Thirty days of what passed the intake pipe, encrypted to a key whose private half is split between two keyholders and is never on a server. Refused items keep the reason code and nothing else, except a refused message the grooming check flagged, whose words are kept sealed.';

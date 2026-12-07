ALTER TABLE public.deposits
  ADD COLUMN sender_name text,
  ADD CONSTRAINT deposits_sender_name_length_check
    CHECK (sender_name IS NULL OR char_length(btrim(sender_name)) BETWEEN 2 AND 100);

NOTIFY pgrst, 'reload schema';

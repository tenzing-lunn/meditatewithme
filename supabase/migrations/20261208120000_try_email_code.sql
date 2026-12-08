-- One try at an email code, counted before it is compared.
--
-- `checkCode` (app/api/_email/codes.ts) used to read `attempts`, compare the
-- hash, then write `attempts + 1`. Two requests sent together both read the
-- same count, so a burst of parallel guesses got far more than five tries at
-- a six-digit code. This takes the try and counts it in one statement: the
-- row lock makes concurrent calls queue, and once five are spent, or the ten
-- minutes are up, it returns nothing and the code is dead. The route then
-- compares the hash it was given; a right code deletes the row as before.
--
-- A try is counted whether it turns out right or wrong, so the fifth try can
-- still be the right one. A code asked for another purpose is not touched and
-- does not spend a try. 5 is `MAX_ATTEMPTS` in lib/emailCode.ts.
--
-- Service role only, like `email_owner`.
--
-- Apply with `supabase db query --linked -f`, never `db push`; then call it
-- back, or read `pg_proc`, to see it is there — see CLAUDE.md.

create or replace function public.try_email_code(addr text, want text)
returns setof public.email_codes
language sql
volatile
security definer
set search_path = ''
as $$
  update public.email_codes
     set attempts = attempts + 1
   where email = lower(addr)
     and purpose = want
     and attempts < 5
     and expires_at > now()
  returning *;
$$;

revoke execute on function public.try_email_code(text, text) from public, anon, authenticated;
grant execute on function public.try_email_code(text, text) to service_role;

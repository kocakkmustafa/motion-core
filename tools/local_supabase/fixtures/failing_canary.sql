-- Deliberately failing canary for tools/local_supabase/run_local_suite.sh.
-- The runner must report FAIL (exit != 0) for this file; if it ever passes, the
-- SQL step is not really executing (an uncalled gate looks green).
do $canary$
begin
  raise exception 'OST-CORE-001 canary: this statement must fail the SQL step';
end;
$canary$;

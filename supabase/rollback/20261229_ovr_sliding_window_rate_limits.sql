-- Undo migration for 20261229_ovr_sliding_window_rate_limits.sql.
-- Do not execute against live data without owner review.

begin;

revoke all on function public.oilgate_check_rate_limit(text, text, integer, integer) from service_role;
drop function if exists public.oilgate_check_rate_limit(text, text, integer, integer);
drop table if exists public.oilgate_rate_limit_hits;

notify pgrst, 'reload schema';

commit;

-- Quarterly Cup renamed to Quarterly League (2026-12-07, Ben's request).
-- 1. Rename the existing leagues' names.
update public.quarterly_cups
set name = replace(name, 'Quarterly Cup', 'Quarterly League')
where name like '%Quarterly Cup%';

-- 2. Make the scheduled 1 Jan FAQ job (see 0085) say "Quarterly League".
do $$
declare
  def text;
begin
  def := pg_get_functiondef('public.apply_faq_2027_changes()'::regprocedure);
  def := replace(def, 'Quarterly Cup', 'Quarterly League');
  execute def;
end
$$;

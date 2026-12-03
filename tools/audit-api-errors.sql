-- Read-only: expected result is zero rows. Run via authenticated Supabase MCP.
select n.nspname as schema_name, p.proname as function_name
from pg_proc p join pg_namespace n on n.oid=p.pronamespace
where n.nspname in ('public','private') and p.prokind='f'
  and p.prosrc ~* '(40001|40P01)';

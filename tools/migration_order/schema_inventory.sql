-- O2-021: catalog inventory of every non-system schema, one object per line,
-- "<kind>|<identity>|<definition>", sorted bytewise. Two databases with the
-- same schema print the same lines. Kinds: schema, relation, column,
-- constraint, index, policy, function, trigger, acl (table/column/function/
-- schema/sequence grants), defacl (default privileges), extension.
-- An ACL of '-' is the built-in default (NULL in the catalog; for a function
-- that means PUBLIC may execute); an empty one means every grant was revoked.
-- View definitions and enum labels are covered by the pg_dump diff only.
-- Run as a superuser (supabase_admin) so no schema is hidden by privileges.
with ns as (
  select oid, nspname from pg_namespace
  where nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
    and nspname not like 'pg_temp_%' and nspname not like 'pg_toast_temp_%'
),
rel as (
  select c.oid, ns.nspname, c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity,
         pg_get_userbyid(c.relowner) as owner, c.relacl
  from pg_class c join ns on ns.oid = c.relnamespace
  where c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')
),
lines as (
  select 'schema|' || nspname || '|owner=' || pg_get_userbyid(n.nspowner) as l
    from pg_namespace n where n.oid in (select oid from ns)
  union all
  select 'acl|schema ' || nspname || '|' || case when n.nspacl is null then '-'
         else array_to_string(array(select x::text from unnest(n.nspacl) x order by 1), ',') end
    from pg_namespace n where n.oid in (select oid from ns)
  union all
  select 'extension|' || e.extname || '|schema=' || e.extnamespace::regnamespace::text || ' version=' || e.extversion
    from pg_extension e
  union all
  select 'relation|' || nspname || '.' || relname || '|kind=' || relkind::text || ' rls=' || relrowsecurity
         || ' force_rls=' || relforcerowsecurity || ' owner=' || owner
    from rel
  union all
  select 'acl|relation ' || nspname || '.' || relname || '|'
         || case when relacl is null then '-'
         else array_to_string(array(select x::text from unnest(relacl) x order by 1), ',') end
    from rel
  union all
  -- Columns keep their order (attnum differs only by dropped columns, which
  -- are listed too, so a dropped-and-readded column is visible).
  select 'column|' || r.nspname || '.' || r.relname || '.' || lpad(a.attnum::text, 4, '0') || ' '
         || case when a.attisdropped then '(dropped)' else a.attname end || '|'
         || format_type(a.atttypid, a.atttypmod) || ' notnull=' || a.attnotnull
         || ' default=' || coalesce(pg_get_expr(d.adbin, d.adrelid), '-')
         || ' identity=' || a.attidentity::text || ' generated=' || a.attgenerated::text
         || ' collation=' || coalesce(nullif(a.attcollation, 0)::regcollation::text, '-')
    from rel r join pg_attribute a on a.attrelid = r.oid and a.attnum > 0
    left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  union all
  select 'acl|column ' || r.nspname || '.' || r.relname || '.' || a.attname || '|'
         || array_to_string(array(select x::text from unnest(a.attacl) x order by 1), ',')
    from rel r join pg_attribute a on a.attrelid = r.oid and a.attnum > 0 and a.attacl is not null
  union all
  select 'constraint|' || ns.nspname || '.' || coalesce(cl.relname, '(domain)') || '.' || co.conname || '|'
         || pg_get_constraintdef(co.oid) || ' deferrable=' || co.condeferrable || ' deferred=' || co.condeferred
         || ' validated=' || co.convalidated
    from pg_constraint co join ns on ns.oid = co.connamespace
    left join pg_class cl on cl.oid = co.conrelid
  union all
  select 'index|' || ns.nspname || '.' || ic.relname || '|' || pg_get_indexdef(i.indexrelid)
    from pg_index i join pg_class ic on ic.oid = i.indexrelid join ns on ns.oid = ic.relnamespace
  union all
  select 'policy|' || p.schemaname || '.' || p.tablename || '.' || p.policyname || '|'
         || p.permissive || ' ' || p.cmd || ' to ' || array_to_string(array(select x from unnest(p.roles) x order by 1), ',')
         || ' using ' || coalesce(p.qual, '-') || ' check ' || coalesce(p.with_check, '-')
    from pg_policies p where p.schemaname in (select nspname from ns)
  union all
  -- Function bodies are compared by md5 of their source (exact text).
  select 'function|' || ns.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')|'
         || 'kind=' || p.prokind::text || ' returns=' || coalesce(pg_get_function_result(p.oid), '-')
         || ' lang=' || l.lanname || ' secdef=' || p.prosecdef || ' volatile=' || p.provolatile::text
         || ' strict=' || p.proisstrict || ' config=' || coalesce(array_to_string(p.proconfig, ','), '-')
         || ' owner=' || pg_get_userbyid(p.proowner) || ' src_md5=' || md5(coalesce(p.prosrc, ''))
    from pg_proc p join ns on ns.oid = p.pronamespace join pg_language l on l.oid = p.prolang
  union all
  select 'acl|function ' || ns.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')|'
         || case when p.proacl is null then '-'
         else array_to_string(array(select x::text from unnest(p.proacl) x order by 1), ',') end
    from pg_proc p join ns on ns.oid = p.pronamespace
  union all
  select 'trigger|' || ns.nspname || '.' || c.relname || '.' || t.tgname || '|' || pg_get_triggerdef(t.oid)
         || ' enabled=' || t.tgenabled::text
    from pg_trigger t join pg_class c on c.oid = t.tgrelid join ns on ns.oid = c.relnamespace
    where not t.tgisinternal
  union all
  select 'defacl|' || pg_get_userbyid(d.defaclrole) || ' ' || coalesce(d.defaclnamespace::regnamespace::text, '*')
         || ' ' || d.defaclobjtype::text || '|' || array_to_string(array(select x::text from unnest(d.defaclacl) x order by 1), ',')
    from pg_default_acl d
)
select l from lines order by l collate "C";

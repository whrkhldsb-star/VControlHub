-- Earlier releases checked another schema's objects. Repair this installation
-- only. teams.ownerId (and its FK) was intentionally removed in October.
DO $$
DECLARE
  s text := current_schema();
  node_table text;
  r record;
BEGIN
  FOREACH node_table IN ARRAY ARRAY['StorageNode', 'storage_nodes'] LOOP
    IF to_regclass(format('%I.%I', s, node_table)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I.%I ADD COLUMN IF NOT EXISTS "hostKeySha256" TEXT', s, node_table);
    END IF;
  END LOOP;

  FOR r IN SELECT * FROM (VALUES
    ('team_members','team_members_teamId_fkey','teamId','teams','CASCADE'),
    ('team_members','team_members_userId_fkey','userId','User','CASCADE'),
    ('User','User_currentTeamId_fkey','currentTeamId','teams','SET NULL'),
    ('quick_services','quick_services_serverId_fkey','serverId','servers','SET NULL'),
    ('quick_services','quick_services_instanceKey_slug_key',NULL,NULL,NULL)
  ) AS c(tbl, name, col, referenced, on_delete) LOOP
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint
      WHERE connamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = current_schema())
        AND conrelid = to_regclass(format('%I.%I', s, r.tbl)) AND conname = r.name) THEN
      IF r.referenced IS NULL THEN
        EXECUTE format('ALTER TABLE %I.%I ADD CONSTRAINT %I UNIQUE ("instanceKey", "slug")', s, r.tbl, r.name);
      ELSE
        EXECUTE format('ALTER TABLE %I.%I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %I.%I(id) ON DELETE %s ON UPDATE CASCADE',
          s, r.tbl, r.name, r.col, s, r.referenced, r.on_delete);
      END IF;
    END IF;
  END LOOP;
END $$;

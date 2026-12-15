-- paperclip:migration-compat online_compatible: swaps the grants 0518 inserted for a narrower key; the previous release never had 0518's rows, and ignores the new key.
-- 0518 gave CEO agents users:manage_permissions, which also opens the member list, inbox agent policies and skill policy.
-- Only 0518's own rows go: unsigned, unscoped, never edited, and stamped by the database clock (microseconds).
-- The app signs a person's grant, and the few paths that can leave one unsigned stamp whole milliseconds.
WITH taken AS (
  DELETE FROM principal_permission_grants
  WHERE principal_type = 'agent'
    AND permission_key = 'users:manage_permissions'
    AND scope IS NULL
    AND granted_by_user_id IS NULL
    AND updated_at = created_at
    AND created_at <> date_trunc('milliseconds', created_at)
  RETURNING company_id, principal_id
)
INSERT INTO principal_permission_grants (company_id, principal_type, principal_id, permission_key, scope)
SELECT taken.company_id, 'agent', taken.principal_id, 'agents:manage_permissions', NULL
FROM taken
JOIN agents AS agent ON agent.id::text = taken.principal_id AND agent.company_id = taken.company_id
WHERE agent.role = 'ceo'
ON CONFLICT (company_id, principal_type, principal_id, permission_key) DO NOTHING;

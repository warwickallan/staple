-- paperclip:migration-compat online_compatible: this one-time insert grants a new permission key that the previous release does not read.
INSERT INTO principal_permission_grants (company_id, principal_type, principal_id, permission_key, scope)
SELECT agent.company_id, 'agent', agent.id::text, 'users:manage_permissions', NULL
FROM agents AS agent
JOIN company_memberships AS membership
  ON membership.company_id = agent.company_id
  AND membership.principal_type = 'agent'
  AND membership.principal_id = agent.id::text
  AND membership.status = 'active'
WHERE agent.role = 'ceo'
  AND agent.status NOT IN ('pending_approval', 'terminated')
  AND NOT (agent.lifecycle_holds ? 'setup')
ON CONFLICT (company_id, principal_type, principal_id, permission_key) DO NOTHING;

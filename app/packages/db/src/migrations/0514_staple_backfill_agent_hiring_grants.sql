-- Transfer previously effective hiring policy once. Subsequent checks use
-- the grant table exclusively, so removing a grant cannot revive the flag.
WITH legacy_hirers AS (
  SELECT a."company_id", a."id"::text AS "principal_id"
  FROM "agents" a
  WHERE a."status" NOT IN ('pending_approval', 'terminated')
    AND a."permissions" ->> 'trustPreset' IS DISTINCT FROM 'low_trust_review'
    AND a."permissions" #>> '{authorizationPolicy,trustPreset}' IS DISTINCT FROM 'low_trust_review'
    AND a."permissions" #>> '{reviewPreset,id}' IS DISTINCT FROM 'low_trust_review'
    AND a."permissions" #>> '{authorizationPolicy,reviewPreset,id}' IS DISTINCT FROM 'low_trust_review'
    AND jsonb_typeof(a."permissions" #> '{authorizationPolicy,trustBoundary}') IS DISTINCT FROM 'object'
    AND (
      a."permissions" -> 'canCreateAgents' = 'true'::jsonb
      OR (
        a."role" = 'ceo'
        AND NOT COALESCE(
          a."permissions" -> 'canCreateAgents' = 'false'::jsonb
          AND a."permissions" #>> '{ceoHiringDeniedBy,actorType}' IN ('user', 'agent')
          AND jsonb_typeof(a."permissions" #> '{ceoHiringDeniedBy,at}') = 'string',
          false
        )
      )
    )
)
INSERT INTO "principal_permission_grants" ("company_id", "principal_type", "principal_id", "permission_key")
SELECT h."company_id", 'agent', h."principal_id", 'agents:create'
FROM legacy_hirers h
WHERE EXISTS (
  SELECT 1 FROM "company_memberships" m
  WHERE m."company_id" = h."company_id" AND m."principal_type" = 'agent'
    AND m."principal_id" = h."principal_id" AND m."status" = 'active'
)
ON CONFLICT ("company_id", "principal_type", "principal_id", "permission_key") DO NOTHING;

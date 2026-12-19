CREATE TABLE IF NOT EXISTS public.sync_leases (
  resource_type text NOT NULL,
  resource_id text NOT NULL,
  owner_id text NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (resource_type, resource_id)
);

ALTER TABLE public.sync_leases ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sync_leases TO service_role;

CREATE OR REPLACE FUNCTION public.rpc_sync_lease_acquire(
  p_resource_type text,
  p_resource_id text,
  p_owner_id text,
  p_ttl_seconds integer DEFAULT 60
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  acquired boolean;
BEGIN
  INSERT INTO public.sync_leases (resource_type, resource_id, owner_id, expires_at)
  VALUES (p_resource_type, p_resource_id, p_owner_id, now() + make_interval(secs => p_ttl_seconds))
  ON CONFLICT (resource_type, resource_id) DO UPDATE
    SET owner_id = EXCLUDED.owner_id,
        expires_at = EXCLUDED.expires_at
    WHERE public.sync_leases.expires_at < now()
       OR public.sync_leases.owner_id = EXCLUDED.owner_id
  RETURNING true INTO acquired;

  RETURN coalesce(acquired, false);
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_sync_lease_release(
  p_resource_type text,
  p_resource_id text,
  p_owner_id text
) RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  DELETE FROM public.sync_leases
  WHERE resource_type = p_resource_type
    AND resource_id = p_resource_id
    AND owner_id = p_owner_id;
$$;

REVOKE ALL ON FUNCTION public.rpc_sync_lease_acquire(text, text, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rpc_sync_lease_release(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_sync_lease_acquire(text, text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.rpc_sync_lease_release(text, text, text) TO service_role;

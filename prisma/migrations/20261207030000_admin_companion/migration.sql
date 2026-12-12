CREATE TABLE IF NOT EXISTS admin_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type varchar(50) NOT NULL,
  severity varchar(20) NOT NULL,
  title varchar(255) NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}',
  is_read boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_admin_events_created ON admin_events (created_at DESC);

CREATE TABLE IF NOT EXISTS admin_login_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_token varchar(255) NOT NULL UNIQUE,
  ip_address varchar(45),
  user_agent text,
  location_hint varchar(100),
  status varchar(20) NOT NULL DEFAULT 'PENDING',
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS admin_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_name varchar(100) NOT NULL DEFAULT 'Admin S24',
  fcm_token text NOT NULL UNIQUE,
  last_active timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE admin_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_login_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_devices ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION public.capture_admin_companion_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  INSERT INTO public.admin_events (event_type, severity, title)
  VALUES (TG_ARGV[0], 'INFO', TG_ARGV[1]);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.capture_admin_companion_event() FROM PUBLIC;

CREATE TRIGGER admin_companion_signup AFTER INSERT ON public.users
FOR EACH ROW EXECUTE FUNCTION public.capture_admin_companion_event('USER_SIGNUP', 'New user signed up');

CREATE TRIGGER admin_companion_verification AFTER INSERT ON public.academic_document_reviews
FOR EACH ROW WHEN (NEW.status = 'PENDING_REVIEW')
EXECUTE FUNCTION public.capture_admin_companion_event('VERIFICATION_REQ', 'Academic document verification requested');

CREATE TRIGGER admin_companion_email AFTER INSERT ON public.support_messages
FOR EACH ROW EXECUTE FUNCTION public.capture_admin_companion_event('EMAIL_IN', 'New support message');


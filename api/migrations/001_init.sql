-- Anahtar API: ilk şema. Tutarlar kuruş (bigint), tarihler date/timestamptz.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Demo saati: DEMO_TODAY günü + gerçek saat (oturum ayarı app.demo_today)
CREATE FUNCTION demo_now() RETURNS timestamptz AS $$
  SELECT CASE WHEN coalesce(current_setting('app.demo_today', true), '') = '' THEN now()
    ELSE ((current_setting('app.demo_today')::date + (now() AT TIME ZONE 'Europe/Istanbul')::time) AT TIME ZONE 'Europe/Istanbul') END
$$ LANGUAGE sql STABLE;


CREATE SEQUENCE receipt_seq START 389;
CREATE SEQUENCE file_no_seq START 148;
CREATE SEQUENCE support_seq START 1001;

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone text NOT NULL UNIQUE,
  name text NOT NULL DEFAULT '',
  email text,
  roles text[] NOT NULL DEFAULT '{tenant}',
  verified boolean NOT NULL DEFAULT false,
  tc_masked text,
  birth_year int,
  app_lock boolean NOT NULL DEFAULT false,
  biometric boolean NOT NULL DEFAULT false,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT demo_now()
);

CREATE TABLE otp_codes (
  phone text PRIMARY KEY,
  code text NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT demo_now()
);

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT demo_now()
);

CREATE TABLE devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform text NOT NULL,
  push_token text,
  created_at timestamptz NOT NULL DEFAULT demo_now()
);

CREATE TABLE notification_prefs (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  rent_reminders boolean NOT NULL DEFAULT true,
  payments boolean NOT NULL DEFAULT true,
  tickets boolean NOT NULL DEFAULT true,
  messages boolean NOT NULL DEFAULT true,
  marketing boolean NOT NULL DEFAULT false
);

CREATE TABLE cards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last4 text NOT NULL,
  exp text NOT NULL,
  brand text NOT NULL,
  holder text NOT NULL DEFAULT '',
  is_default boolean NOT NULL DEFAULT false,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT demo_now()
);

CREATE TABLE properties (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id),
  title text NOT NULL,            -- "Moda Cad. 24/6"
  district text NOT NULL,         -- "Kadıköy"
  type text NOT NULL DEFAULT 'Konut',
  rent bigint NOT NULL,
  deposit bigint NOT NULL DEFAULT 0,
  pay_day int NOT NULL DEFAULT 1,
  floor text,
  rooms text,
  image text,
  created_at timestamptz NOT NULL DEFAULT demo_now()
);

CREATE TABLE agents (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  office text NOT NULL,
  license text NOT NULL,
  city text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'in_review' CHECK (status IN ('in_review','approved','rejected')),
  rating numeric(2,1),
  applied_at timestamptz NOT NULL DEFAULT demo_now(),
  decided_at timestamptz
);

CREATE TABLE leases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES properties(id),
  landlord_id uuid NOT NULL REFERENCES users(id),
  tenant_id uuid REFERENCES users(id),
  agent_id uuid REFERENCES users(id),
  rent bigint NOT NULL,
  fee bigint NOT NULL,
  tax bigint NOT NULL,
  total bigint NOT NULL,
  fee_rate numeric(5,4) NOT NULL DEFAULT 0.03,
  pay_day int NOT NULL,
  start_date date NOT NULL,
  end_date date NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','in_review','active','ended')),
  contract_status text NOT NULL DEFAULT 'none' CHECK (contract_status IN ('none','uploaded','in_review','verified','needs_docs')),
  contract_file_name text,
  contract_pages int,
  contract_version int NOT NULL DEFAULT 0,
  contract_verified_at timestamptz,
  contract_note text,
  docs_requested boolean NOT NULL DEFAULT false,
  deposit_amount bigint NOT NULL DEFAULT 0,
  deposit_status text NOT NULL DEFAULT 'pending' CHECK (deposit_status IN ('pending','received')),
  deposit_received_at date,
  deposit_recorded_at date,
  deposit_receipt_uploaded_at date,
  deposit_method text,
  deposit_reference text,
  deposit_receipt_image text,
  created_at timestamptz NOT NULL DEFAULT demo_now()
);
CREATE INDEX leases_tenant ON leases(tenant_id);
CREATE INDEX leases_landlord ON leases(landlord_id);
CREATE INDEX leases_agent ON leases(agent_id);
CREATE INDEX leases_property ON leases(property_id);

CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lease_id uuid NOT NULL REFERENCES leases(id),
  period text NOT NULL,           -- 2026-12
  kind text NOT NULL DEFAULT 'rent' CHECK (kind IN ('rent','duplicate')),
  rent bigint NOT NULL,
  fee bigint NOT NULL,
  tax bigint NOT NULL,
  total bigint NOT NULL,
  due_date date NOT NULL,
  status text NOT NULL CHECK (status IN ('upcoming','due','processing','paid','failed','refunded')),
  paid_at timestamptz,
  card_last4 text,
  receipt_no text,
  refunded_at timestamptz,
  refund_note text,
  created_at timestamptz NOT NULL DEFAULT demo_now()
);
CREATE INDEX payments_lease ON payments(lease_id);
CREATE UNIQUE INDEX payments_lease_period_rent ON payments(lease_id, period) WHERE kind = 'rent';

CREATE TABLE payment_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL REFERENCES payments(id),
  user_id uuid REFERENCES users(id),
  link_token text,
  card_last4 text NOT NULL,
  bank text NOT NULL,
  amount bigint NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','failed','expired')),
  attempts int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT demo_now()
);

CREATE TABLE landlord_accounts (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  holder text NOT NULL,
  iban text NOT NULL,
  verified boolean NOT NULL DEFAULT true,
  pending_iban text,
  pending_holder text,
  pending_at date,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL REFERENCES payments(id),
  lease_id uuid NOT NULL REFERENCES leases(id),
  landlord_id uuid NOT NULL REFERENCES users(id),
  amount bigint NOT NULL,
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','sent','paid')),
  period text NOT NULL,
  due_by date NOT NULL,
  sent_at date,
  iban_masked text,
  created_at timestamptz NOT NULL DEFAULT demo_now()
);
CREATE INDEX payouts_landlord ON payouts(landlord_id);

CREATE TABLE payment_links (
  token text PRIMARY KEY,
  payment_id uuid NOT NULL REFERENCES payments(id),
  created_by uuid REFERENCES users(id),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT demo_now()
);

CREATE TABLE files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid REFERENCES users(id),
  lease_id uuid REFERENCES leases(id),
  kind text NOT NULL DEFAULT 'photo',
  mime text NOT NULL,
  path text NOT NULL,
  size int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT demo_now()
);

CREATE TABLE inventory_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  name text NOT NULL,
  detail text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'Çalışıyor',
  image text,
  notes text,
  specs jsonb NOT NULL DEFAULT '[]',
  sort int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT demo_now()
);

CREATE TABLE inventory_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id uuid NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT demo_now()
);

CREATE TABLE handovers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lease_id uuid NOT NULL REFERENCES leases(id),
  kind text NOT NULL DEFAULT 'entry' CHECK (kind IN ('entry','exit')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_approval','approved','needs_changes')),
  date date NOT NULL,
  meters jsonb NOT NULL DEFAULT '[]',
  keys_count int,
  signed_by_tenant boolean NOT NULL DEFAULT false,
  signed_by_landlord boolean NOT NULL DEFAULT false,
  finished_at timestamptz,
  UNIQUE (lease_id, kind)
);

CREATE TABLE handover_rooms (
  handover_id uuid NOT NULL REFERENCES handovers(id) ON DELETE CASCADE,
  key text NOT NULL,
  name text NOT NULL,
  note text NOT NULL DEFAULT '',
  condition text NOT NULL DEFAULT 'ok',
  done boolean NOT NULL DEFAULT false,
  sort int NOT NULL DEFAULT 0,
  PRIMARY KEY (handover_id, key)
);

CREATE TABLE handover_photos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  handover_id uuid NOT NULL REFERENCES handovers(id) ON DELETE CASCADE,
  room_key text NOT NULL,
  phase text NOT NULL DEFAULT 'entry' CHECK (phase IN ('entry','exit')),
  image text NOT NULL,          -- tasarım görseli adı ya da /files/:id
  note text,
  taken_at timestamptz NOT NULL DEFAULT demo_now(),
  lat double precision,
  lng double precision,
  created_by uuid REFERENCES users(id)
);

CREATE TABLE tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lease_id uuid NOT NULL REFERENCES leases(id),
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  category text NOT NULL DEFAULT 'Diğer',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved','closed')),
  created_by uuid NOT NULL REFERENCES users(id),
  photos jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT demo_now()
);

CREATE TABLE ticket_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id),
  kind text NOT NULL CHECK (kind IN ('created','seen','scheduled','status','comment')),
  title text,
  body text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT demo_now()
);

CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lease_id uuid NOT NULL REFERENCES leases(id),
  thread text NOT NULL DEFAULT 'party' CHECK (thread IN ('party','support')),
  sender_id uuid REFERENCES users(id),   -- NULL: Anahtar Destek
  body text NOT NULL,
  read boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT demo_now()
);
CREATE INDEX messages_lease ON messages(lease_id, created_at);

CREATE TABLE rent_increases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lease_id uuid NOT NULL REFERENCES leases(id),
  current_rent bigint NOT NULL,
  proposed_rent bigint NOT NULL,
  effective date NOT NULL,
  legal_cap_percent numeric(5,2) NOT NULL,
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','accepted','rejected')),
  response_note text,
  created_at timestamptz NOT NULL DEFAULT demo_now(),
  responded_at timestamptz
);

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL,
  body text NOT NULL,
  kind text NOT NULL,
  category text NOT NULL DEFAULT 'Dosya',
  link text,
  read boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT demo_now()
);
CREATE INDEX notifications_user ON notifications(user_id, created_at DESC);

CREATE TABLE invites (
  code text PRIMARY KEY,
  property_id uuid NOT NULL REFERENCES properties(id),
  lease_id uuid REFERENCES leases(id),
  file_id uuid,
  inviter_id uuid NOT NULL REFERENCES users(id),
  role text NOT NULL DEFAULT 'tenant' CHECK (role IN ('tenant','landlord')),
  name text,
  phone text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','cancelled')),
  sent_at date NOT NULL,
  valid_days int NOT NULL DEFAULT 7,
  accepted_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT demo_now()
);

CREATE TABLE agent_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_no text NOT NULL UNIQUE,
  agent_id uuid NOT NULL REFERENCES users(id),
  lease_id uuid NOT NULL REFERENCES leases(id),
  stage text NOT NULL DEFAULT 'invited' CHECK (stage IN ('invited','terms','handover','draft','egov','done')),
  needs_changes boolean NOT NULL DEFAULT false,
  landlord_name text NOT NULL,
  landlord_phone text NOT NULL,
  tenant_name text NOT NULL,
  tenant_phone text NOT NULL,
  draft_clauses jsonb,
  draft_notes text,
  draft_sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT demo_now(),
  completed_at timestamptz
);
CREATE INDEX agent_files_agent ON agent_files(agent_id);
CREATE INDEX agent_files_lease ON agent_files(lease_id);

CREATE TABLE file_steps (
  file_id uuid NOT NULL REFERENCES agent_files(id) ON DELETE CASCADE,
  key text NOT NULL,
  idx int NOT NULL,
  title text NOT NULL,
  status text NOT NULL DEFAULT 'todo' CHECK (status IN ('done','current','todo')),
  at timestamptz,
  PRIMARY KEY (file_id, key)
);

CREATE TABLE approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_id uuid NOT NULL REFERENCES agent_files(id) ON DELETE CASCADE,
  step text NOT NULL CHECK (step IN ('terms','handover','draft')),
  party text NOT NULL CHECK (party IN ('tenant','landlord')),
  phone text NOT NULL,
  user_id uuid REFERENCES users(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT demo_now(),
  decided_at timestamptz
);
CREATE INDEX approvals_file ON approvals(file_id);
CREATE INDEX approvals_phone ON approvals(phone);

CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_id uuid REFERENCES agent_files(id) ON DELETE CASCADE,
  lease_id uuid REFERENCES leases(id),
  kind text NOT NULL,
  value text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT demo_now()
);

CREATE TABLE support_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_no text NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id),
  subject text NOT NULL,
  message text NOT NULL,
  category text,
  created_at timestamptz NOT NULL DEFAULT demo_now()
);

CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  user_id uuid,
  action text NOT NULL,
  target text,
  meta jsonb,
  created_at timestamptz NOT NULL DEFAULT demo_now()
);

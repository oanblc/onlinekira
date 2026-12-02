-- F0: dosya bazlı üyelik, kimlik alanları, şart sürümleri, işlem günlüğü, durum makinesi, mülk anahtarı, sistem ayarları

-- Sistem ayarları (yönetim ucundan değişir)
CREATE TABLE settings (key text PRIMARY KEY, value numeric NOT NULL, updated_at timestamptz NOT NULL DEFAULT demo_now());
CREATE TABLE settings_log (id bigserial PRIMARY KEY, key text NOT NULL, old_value numeric, new_value numeric NOT NULL, at timestamptz NOT NULL DEFAULT demo_now());

-- Kimlik alanları: bir kimlik bir hesaba bağlıdır
ALTER TABLE users ADD COLUMN tc_hash text, ADD COLUMN tc_last4 text, ADD COLUMN nationality text NOT NULL DEFAULT 'TR', ADD COLUMN doc_no_last4 text;
CREATE UNIQUE INDEX users_tc_hash ON users(tc_hash) WHERE tc_hash IS NOT NULL;

-- Mülk anahtarı: yazım farklarını yutan normalleştirilmiş adres
CREATE FUNCTION norm_key(t text) RETURNS text AS $$
  SELECT regexp_replace(lower(translate(coalesce(t, ''), 'İIıŞşĞğÜüÖöÇç', 'iiissgguuoocc')), '[^a-z0-9]', '', 'g')
$$ LANGUAGE sql IMMUTABLE;
ALTER TABLE properties ADD COLUMN property_key text;
UPDATE properties SET property_key = norm_key(title) || '|' || norm_key(district);
CREATE FUNCTION properties_key() RETURNS trigger AS $$
BEGIN NEW.property_key := norm_key(NEW.title) || '|' || norm_key(NEW.district); RETURN NEW; END $$ LANGUAGE plpgsql;
CREATE TRIGGER properties_key_t BEFORE INSERT OR UPDATE OF title, district ON properties FOR EACH ROW EXECUTE FUNCTION properties_key();

-- Dosya durumu ve dosyaya kilitlenen emlakçı payı
ALTER TABLE leases ADD COLUMN property_key text,
  ADD COLUMN file_state text NOT NULL DEFAULT 'preparing' CHECK (file_state IN ('preparing','awaiting','active','ending','closed','suspended','identity_mismatch')),
  ADD COLUMN agent_share_rate numeric(5,4) NOT NULL DEFAULT 0;
UPDATE leases l SET property_key = p.property_key FROM properties p WHERE p.id = l.property_id;
UPDATE leases SET file_state = CASE status WHEN 'active' THEN 'active' WHEN 'ended' THEN 'closed' WHEN 'in_review' THEN 'awaiting' ELSE 'preparing' END;
CREATE UNIQUE INDEX leases_open_property ON leases(property_key) WHERE file_state <> 'closed';

CREATE FUNCTION leases_state_insert() RETURNS trigger AS $$
BEGIN
  NEW.property_key := (SELECT property_key FROM properties WHERE id = NEW.property_id);
  NEW.file_state := CASE NEW.status WHEN 'active' THEN 'active' WHEN 'ended' THEN 'closed' WHEN 'in_review' THEN 'awaiting' ELSE 'preparing' END;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER leases_state_insert_t BEFORE INSERT ON leases FOR EACH ROW EXECUTE FUNCTION leases_state_insert();

-- Sözleşme durumu değişince dosya durumu eşlenir; askı, kimlik uyuşmazlığı ve bitiş süreci korunur
CREATE FUNCTION leases_state_update() RETURNS trigger AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NEW.status = 'ended' THEN NEW.file_state := 'closed';
    ELSIF OLD.file_state IN ('suspended','identity_mismatch','ending','closed') THEN NEW.file_state := OLD.file_state;
    ELSE NEW.file_state := CASE NEW.status WHEN 'active' THEN 'active' WHEN 'in_review' THEN 'awaiting' ELSE 'preparing' END;
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER leases_state_update_t BEFORE UPDATE ON leases FOR EACH ROW EXECUTE FUNCTION leases_state_update();

-- İşlem günlüğü (G6)
CREATE TABLE file_events (
  id bigserial PRIMARY KEY,
  lease_id uuid NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
  actor_id uuid REFERENCES users(id),
  kind text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT demo_now()
);
CREATE INDEX file_events_lease ON file_events(lease_id, id);

CREATE FUNCTION leases_state_log() RETURNS trigger AS $$
BEGIN
  INSERT INTO file_events(lease_id, kind, data) VALUES (NEW.id, 'state_changed', jsonb_build_object('from', OLD.file_state, 'to', NEW.file_state));
  RETURN NULL;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER leases_state_log_t AFTER UPDATE ON leases FOR EACH ROW WHEN (OLD.file_state IS DISTINCT FROM NEW.file_state) EXECUTE FUNCTION leases_state_log();

-- Dosya üyeliği: rol kişiye değil dosyaya bağlıdır (K1, K2, G3)
CREATE TABLE file_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lease_id uuid NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  role text NOT NULL CHECK (role IN ('tenant','landlord','agent')),
  phone text NOT NULL,
  name text NOT NULL DEFAULT '',
  identity_status text NOT NULL DEFAULT 'pending' CHECK (identity_status IN ('pending','verified','mismatch','disowned')),
  verified_at timestamptz,
  claimed_tc_hash text,
  claimed_tc_last4 text,
  claimed_birth_year int,
  joined_at timestamptz NOT NULL DEFAULT demo_now(),
  left_at timestamptz
);
CREATE UNIQUE INDEX file_members_role ON file_members(lease_id, role) WHERE left_at IS NULL;
CREATE UNIQUE INDEX file_members_person ON file_members(lease_id, user_id) WHERE left_at IS NULL;
CREATE INDEX file_members_user ON file_members(user_id) WHERE left_at IS NULL;

CREATE FUNCTION sync_file_members() RETURNS trigger AS $$
DECLARE r text; newid uuid; cur record; had boolean;
BEGIN
  FOREACH r IN ARRAY ARRAY['landlord','tenant','agent'] LOOP
    newid := CASE r WHEN 'landlord' THEN NEW.landlord_id WHEN 'tenant' THEN NEW.tenant_id ELSE NEW.agent_id END;
    SELECT * INTO cur FROM file_members WHERE lease_id = NEW.id AND role = r AND left_at IS NULL;
    had := FOUND;
    IF had AND (newid IS NULL OR cur.user_id <> newid) THEN
      UPDATE file_members SET left_at = demo_now() WHERE id = cur.id;
      INSERT INTO file_events(lease_id, kind, data) VALUES (NEW.id, 'member_left', jsonb_build_object('role', r, 'userId', cur.user_id));
      had := false;
    END IF;
    IF newid IS NOT NULL AND NOT had THEN
      INSERT INTO file_members(lease_id, user_id, role, phone, name) SELECT NEW.id, u.id, r, u.phone, u.name FROM users u WHERE u.id = newid;
      INSERT INTO file_events(lease_id, kind, data) VALUES (NEW.id, 'member_joined', jsonb_build_object('role', r, 'userId', newid));
    END IF;
  END LOOP;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER leases_members_t AFTER INSERT OR UPDATE OF landlord_id, tenant_id, agent_id ON leases FOR EACH ROW EXECUTE FUNCTION sync_file_members();
UPDATE leases SET landlord_id = landlord_id;

-- Şart sürümleri: onaylı sürüm sessizce değişmez (O3)
CREATE TABLE terms_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lease_id uuid NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
  version int NOT NULL,
  terms jsonb NOT NULL,
  reason text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT demo_now(),
  UNIQUE (lease_id, version)
);
CREATE FUNCTION backfill_terms_versions() RETURNS void AS $$
  INSERT INTO terms_versions(lease_id, version, terms, reason)
  SELECT l.id, 1, jsonb_build_object('rent', l.rent, 'deposit', l.deposit_amount, 'startDate', l.start_date, 'endDate', l.end_date, 'payDay', l.pay_day,
    'increaseType', l.increase_type, 'increaseValue', l.increase_value, 'feeRate', l.fee_rate), 'İlk sürüm'
  FROM leases l WHERE NOT EXISTS (SELECT 1 FROM terms_versions t WHERE t.lease_id = l.id)
$$ LANGUAGE sql;
SELECT backfill_terms_versions();

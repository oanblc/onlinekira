-- F5: depozito ödemesi, aktarım hatası, emlakçı kazancı, gecikme hatırlatmaları, resmi tatiller, dosya yaşam döngüsü
ALTER TABLE payments DROP CONSTRAINT payments_kind_check;
ALTER TABLE payments ADD CONSTRAINT payments_kind_check CHECK (kind IN ('rent','duplicate','deposit'));
ALTER TABLE payouts DROP CONSTRAINT payouts_status_check;
ALTER TABLE payouts ADD CONSTRAINT payouts_status_check CHECK (status IN ('scheduled','sent','paid','failed'));
ALTER TABLE payouts ADD COLUMN fail_reason text;
ALTER TABLE landlord_accounts ADD COLUMN entered_by uuid REFERENCES users(id);

ALTER TABLE agents ADD COLUMN iban text, ADD COLUMN iban_holder text, ADD COLUMN tax_no text, ADD COLUMN tax_office text, ADD COLUMN company_title text;

CREATE TABLE agent_earnings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL UNIQUE REFERENCES payments(id),
  lease_id uuid NOT NULL REFERENCES leases(id),
  agent_id uuid NOT NULL REFERENCES users(id),
  amount bigint NOT NULL,
  rate numeric(5,4) NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','reversed')),
  created_at timestamptz NOT NULL DEFAULT demo_now(),
  paid_at timestamptz,
  reversed_at timestamptz
);
CREATE INDEX agent_earnings_agent ON agent_earnings(agent_id);

CREATE TABLE payment_reminders (
  payment_id uuid NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
  kind text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT demo_now(),
  PRIMARY KEY (payment_id, kind)
);

CREATE TABLE holidays (day date PRIMARY KEY, name text NOT NULL);

ALTER TABLE leases ADD COLUMN deposit_refund_status text NOT NULL DEFAULT 'none' CHECK (deposit_refund_status IN ('none','refunded')),
  ADD COLUMN deposit_refund_note text, ADD COLUMN deposit_refunded_at date;
CREATE TABLE terminations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lease_id uuid NOT NULL REFERENCES leases(id),
  end_date date NOT NULL,
  reason text NOT NULL,
  proposed_by uuid REFERENCES users(id),
  tenant_ok boolean NOT NULL DEFAULT false,
  landlord_ok boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','cancelled')),
  created_at timestamptz NOT NULL DEFAULT demo_now()
);
CREATE UNIQUE INDEX terminations_open ON terminations(lease_id) WHERE status='pending';

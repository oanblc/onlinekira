-- F3: onay hatırlatmaları (aynı hatırlatma bir kez gider)
CREATE TABLE approval_reminders (
  approval_id uuid NOT NULL REFERENCES approvals(id) ON DELETE CASCADE,
  day int NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT demo_now(),
  PRIMARY KEY (approval_id, day)
);

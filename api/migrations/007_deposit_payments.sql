-- Depozito sistemden ödenir: aktarım türü
ALTER TABLE payouts ADD COLUMN kind text NOT NULL DEFAULT 'rent' CHECK (kind IN ('rent','deposit'));

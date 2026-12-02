ALTER TABLE leases ADD COLUMN increase_type text CHECK (increase_type IN ('inflation','percent','other'));
ALTER TABLE leases ADD COLUMN increase_value text;

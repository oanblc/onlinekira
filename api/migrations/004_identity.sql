-- F1a: çip kimliği (NFC) ile doğrulama
ALTER TABLE users ADD COLUMN chip_name text, ADD COLUMN identity_method text, ADD COLUMN identity_verified_at timestamptz;
ALTER TABLE file_members ADD COLUMN identity_method text, ADD COLUMN identity_reason text;

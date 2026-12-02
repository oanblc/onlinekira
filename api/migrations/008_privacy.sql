-- F6: kimlik numarası şifreli saklanır (tarafların birbirini görmesi için), hesap silme talebi, danışman askıya alma
ALTER TABLE users ADD COLUMN tc_enc text, ADD COLUMN deletion_requested_at timestamptz;
ALTER TABLE agents DROP CONSTRAINT agents_status_check;
ALTER TABLE agents ADD CONSTRAINT agents_status_check CHECK (status IN ('in_review','approved','rejected','suspended'));

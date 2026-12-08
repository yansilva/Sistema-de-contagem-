-- Reversão de 012_refresh_reenvio_e_autoria.sql. Rode antes de voltar o código para a versão anterior
-- só se precisar: o código anterior não usa nenhuma destas colunas.
ALTER TABLE refresh_tokens DROP COLUMN IF EXISTS substituido_em;

ALTER TABLE contagens
  ADD COLUMN IF NOT EXISTS reaberto_por UUID REFERENCES usuarios(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS motivo_reabertura VARCHAR(500),
  ADD COLUMN IF NOT EXISTS revisao INTEGER DEFAULT 1 NOT NULL;

DELETE FROM schema_migrations WHERE nome = '012_refresh_reenvio_e_autoria.sql';

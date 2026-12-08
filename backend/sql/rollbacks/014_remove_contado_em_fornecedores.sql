-- Reversão de 014_remove_contado_em_fornecedores.sql. Recria a coluna; as linhas existentes ficam com NULL
-- (a data original não volta) e só as novas recebem NOW(). Se a reversão for definitiva, volte a linha no
-- schema.sql também.
ALTER TABLE contagem_fornecedores ADD COLUMN IF NOT EXISTS contado_em TIMESTAMPTZ;
ALTER TABLE contagem_fornecedores ALTER COLUMN contado_em SET DEFAULT NOW();
DELETE FROM schema_migrations WHERE nome = '014_remove_contado_em_fornecedores.sql';

-- Reversão de 013_remove_indices_redundantes.sql (recria os índices redundantes; normalmente desnecessário).
-- Atenção: schema.sql não os cria mais; se a reversão for definitiva, volte as linhas no schema.sql também.
CREATE INDEX IF NOT EXISTS idx_usuarios_email ON usuarios(email);
CREATE INDEX IF NOT EXISTS idx_produtos_codigo ON produtos(empresa_id, codigo);
CREATE INDEX IF NOT EXISTS idx_empresas_email_contato ON empresas(email_contato);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_hash ON refresh_tokens(token_hash);
CREATE INDEX IF NOT EXISTS idx_usuarios_empresa ON usuarios(empresa_id);
CREATE INDEX IF NOT EXISTS idx_contagens_empresa ON contagens(empresa_id);
CREATE INDEX IF NOT EXISTS idx_contagem_fornecedores_contagem ON contagem_fornecedores(contagem_id);
CREATE INDEX IF NOT EXISTS idx_contagem_itens_fornecedor ON contagem_itens(contagem_fornecedor_id);
DELETE FROM schema_migrations WHERE nome = '013_remove_indices_redundantes.sql';

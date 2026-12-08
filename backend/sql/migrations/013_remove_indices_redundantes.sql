-- 013: remove índices que só repetem outro índice da mesma tabela. Cada escrita mantinha os dois.
-- Iguais a uma UNIQUE (o Postgres já cria o índice da UNIQUE):
--   idx_usuarios_email = usuarios_email_key; idx_produtos_codigo = produtos_empresa_id_codigo_key;
--   idx_empresas_email_contato = empresas_email_contato_key; idx_refresh_tokens_hash = refresh_tokens_token_hash_key.
-- Prefixo de um índice composto, que atende as mesmas buscas pela primeira coluna:
--   idx_usuarios_empresa (idx_usuarios_empresa_ativo); idx_contagens_empresa (idx_contagens_empresa_status);
--   idx_contagem_fornecedores_contagem (uq_contagem_fornecedor);
--   idx_contagem_itens_fornecedor (idx_contagem_itens_fornecedor_produto).
-- Idempotente (IF EXISTS). Nenhum dado é alterado. schema.sql também deixou de criá-los.
-- Reversão: backend/sql/rollbacks/013_remove_indices_redundantes.sql.
DROP INDEX IF EXISTS idx_usuarios_email;
DROP INDEX IF EXISTS idx_produtos_codigo;
DROP INDEX IF EXISTS idx_empresas_email_contato;
DROP INDEX IF EXISTS idx_refresh_tokens_hash;
DROP INDEX IF EXISTS idx_usuarios_empresa;
DROP INDEX IF EXISTS idx_contagens_empresa;
DROP INDEX IF EXISTS idx_contagem_fornecedores_contagem;
DROP INDEX IF EXISTS idx_contagem_itens_fornecedor;

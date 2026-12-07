-- Reversão de 011_enable_rls_tabelas_operacionais.sql. NÃO rodar em produção: lá o RLS destas tabelas
-- já existia antes da 011, e desligá-lo expõe usuarios, refresh_tokens etc. pela Data API do Supabase.
-- Serve só para bancos locais ou de teste. Nenhum dado é alterado.
ALTER TABLE empresas DISABLE ROW LEVEL SECURITY;
ALTER TABLE usuarios DISABLE ROW LEVEL SECURITY;
ALTER TABLE produtos DISABLE ROW LEVEL SECURITY;
ALTER TABLE historico_importacao_estoque DISABLE ROW LEVEL SECURITY;
ALTER TABLE contagens DISABLE ROW LEVEL SECURITY;
ALTER TABLE contagem_fornecedores DISABLE ROW LEVEL SECURITY;
ALTER TABLE contagem_itens DISABLE ROW LEVEL SECURITY;
ALTER TABLE refresh_tokens DISABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs DISABLE ROW LEVEL SECURITY;
DELETE FROM schema_migrations WHERE nome = '011_enable_rls_tabelas_operacionais.sql';

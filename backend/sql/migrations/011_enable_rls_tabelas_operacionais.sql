-- 011: liga RLS nas 9 tabelas que a 005 não cobriu, igualando o repositório à produção
-- (lá as 12 tabelas de public já têm RLS, ligado à mão). Sem policies de propósito: nenhum papel
-- da Data API (anon, authenticated) lê ou grava. O backend conecta como dono das tabelas
-- (postgres, BYPASSRLS) e não é afetado; por isso não usar FORCE ROW LEVEL SECURITY.
-- Idempotente: ligar RLS já ligado não faz nada. Nenhum dado é alterado.
-- Reversão: backend/sql/rollbacks/011_enable_rls_tabelas_operacionais.sql.
ALTER TABLE empresas ENABLE ROW LEVEL SECURITY;
ALTER TABLE usuarios ENABLE ROW LEVEL SECURITY;
ALTER TABLE produtos ENABLE ROW LEVEL SECURITY;
ALTER TABLE historico_importacao_estoque ENABLE ROW LEVEL SECURITY;
ALTER TABLE contagens ENABLE ROW LEVEL SECURITY;
ALTER TABLE contagem_fornecedores ENABLE ROW LEVEL SECURITY;
ALTER TABLE contagem_itens ENABLE ROW LEVEL SECURITY;
ALTER TABLE refresh_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;

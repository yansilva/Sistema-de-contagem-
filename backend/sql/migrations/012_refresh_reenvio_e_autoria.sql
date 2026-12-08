-- 012: (1) refresh_tokens guarda quando o token foi trocado (substituido_em), para tolerar o reenvio
-- do mesmo refresh quando a resposta da troca se perde na rede (4G fraco), sem tratar como roubo.
-- substituido_por já existia (VARCHAR(64), sem uso) e passa a guardar o hash do token que substituiu este.
-- (2) remove colunas de contagens que nenhum código lê nem grava (reabertura nunca existiu).
-- Em produção, 2026-12-08: as três colunas estavam vazias (revisao = 1 em todas as linhas).
-- Compatível com o código anterior: ele não usa nenhuma das colunas tocadas aqui.
-- Reversão: backend/sql/rollbacks/012_refresh_reenvio_e_autoria.sql.
ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS substituido_em TIMESTAMPTZ;

ALTER TABLE contagens
  DROP COLUMN IF EXISTS reaberto_por,
  DROP COLUMN IF EXISTS motivo_reabertura,
  DROP COLUMN IF EXISTS revisao;

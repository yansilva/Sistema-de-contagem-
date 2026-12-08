-- 014: remove contagem_fornecedores.contado_em. Só recebia o DEFAULT NOW() na criação da linha, nunca era
-- atualizada e nenhuma tela lia (a API mandava o campo e o frontend ignorava). A data que vale é
-- contagem_itens.contado_em, que fica.
-- Ordem na produção: publicar o código que não lê mais a coluna ANTES desta migração; o código anterior
-- seleciona cf.contado_em na lista e no detalhe de contagens.
-- Reversão: backend/sql/rollbacks/014_remove_contado_em_fornecedores.sql (a data original não volta).
ALTER TABLE contagem_fornecedores DROP COLUMN IF EXISTS contado_em;

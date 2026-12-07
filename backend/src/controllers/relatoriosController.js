const { query } = require('../config/db');
const { gerarExcelContagem } = require('../services/excel');
const { AppError, NotFoundError, ValidationError } = require('../errors/AppError');

/**
 * GET /api/relatorios/contagens/:id/excel
 * Gera e retorna arquivo .xlsx com as diferenças de uma contagem
 */
async function excelContagem(req, res, next) {
  try {
    const { id } = req.params;

    // Verificar se a contagem pertence à empresa
    const contagem = await query(
      `SELECT c.id, c.tipo, c.status, c.finalizado_em, c.tem_diferenca
       FROM contagens c
       WHERE c.id = $1 AND c.empresa_id = $2`,
      [id, req.empresaId]
    );

    if (contagem.rows.length === 0) {
      throw new NotFoundError('Contagem não encontrada.', 'CONTAGEM_NAO_ENCONTRADA');
    }
    if (contagem.rows[0].tipo === 'pecas_queijo') {
      throw new AppError('Relatório de diferenças não se aplica à contagem de peças.', 400, 'RELATORIO_NAO_APLICAVEL');
    }
    if (contagem.rows[0].status !== 'finalizada') {
      throw new ValidationError('Finalize a contagem antes de exportar as diferenças.');
    }

    // Buscar fornecedores e itens com diferença
    const itens = await query(
      `SELECT cf.fornecedor, ci.codigo, ci.nome, ci.estoque_referencia,
              ci.quantidade_contada, ci.diferenca, ci.quantidade_vencida,
              ci.estoque_antes_baixa_vencidos, ci.quantidade_vencida_baixada
       FROM contagem_itens ci
       JOIN contagem_fornecedores cf ON cf.id = ci.contagem_fornecedor_id
       WHERE cf.contagem_id = $1
         AND ci.quantidade_contada IS NOT NULL
         AND (ci.diferenca <> 0 OR ci.quantidade_vencida > 0)
       ORDER BY cf.fornecedor, ci.codigo`,
      [id]
    );

    if (itens.rows.length === 0) {
      throw new ValidationError(
        'Esta contagem não possui divergências nem produtos vencidos para exportação.',
        'SEM_DIFERENCAS'
      );
    }

    // Gerar Excel
    const data = contagem.rows[0].finalizado_em || new Date();
    const buffer = await gerarExcelContagem(itens.rows);

    // Nome do arquivo com a data de São Paulo (na Vercel o servidor roda em UTC)
    const dataLocal = new Date(data).toLocaleDateString('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric'
    }).replace(/\//g, '_');
    const nomeArquivo = `diferenca_estoque_${dataLocal}.xlsx`;

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${nomeArquivo}"`);
    res.send(buffer);
  } catch (err) {
    next(err);
  }
}

module.exports = { excelContagem };

const { query } = require('../config/db');
const { withTransaction } = require('../config/transaction');
const { AppError, NotFoundError, ConflictError } = require('../errors/AppError');
const auditService = require('../services/auditService');
const { isAdministrador, serializeProdutos } = require('../serializers/produtoSerializer');

/**
 * Procura um produto INATIVO da empresa com o mesmo SKU.
 * O UNIQUE(empresa_id, codigo) conta a linha inativa, então o cadastro precisa reativá-la em vez de duplicar.
 */
async function buscarProdutoInativoPorCodigo(client, empresaId, codigo) {
  const result = await client.query(
    'SELECT id, codigo, nome FROM produtos WHERE empresa_id = $1 AND codigo = $2 AND ativo = FALSE',
    [empresaId, codigo]
  );
  return result.rows[0] || null;
}

function erroProdutoInativoExiste(produtoInativo) {
  return new AppError(
    `Este SKU pertence a um produto excluído (${produtoInativo.nome}). Reative o produto antigo para usá-lo novamente.`,
    409,
    'PRODUTO_INATIVO_EXISTE',
    { produto_inativo: { id: produtoInativo.id, codigo: produtoInativo.codigo, nome: produtoInativo.nome } }
  );
}

/**
 * GET /api/produtos
 * Lista produtos ativos da empresa com suporte a paginação, busca e filtros
 */
async function listar(req, res, next) {
  try {
    const {
      page = 1,
      limit = 20,
      search,
      fornecedor,
      contagem_em_pecas,
      sort = 'fornecedor',
      order = 'asc'
    } = req.query;

    const offset = (page - 1) * limit;
    const params = [req.empresaId];
    let whereClauses = 'WHERE empresa_id = $1 AND ativo = TRUE';

    if (search) {
      params.push(`%${search.trim()}%`);
      whereClauses += ` AND (nome ILIKE $${params.length} OR codigo ILIKE $${params.length})`;
    }

    if (fornecedor) {
      params.push(fornecedor.trim());
      whereClauses += ` AND fornecedor = $${params.length}`;
    }

    if (contagem_em_pecas !== undefined) {
      params.push(contagem_em_pecas);
      whereClauses += ` AND contagem_em_pecas = $${params.length}`;
    }

    // Contagem total para paginação
    const countResult = await query(
      `SELECT COUNT(*)::int AS total FROM produtos ${whereClauses}`,
      params
    );
    const total = countResult.rows[0]?.total || 0;
    const totalPages = Math.ceil(total / limit) || 1;

    // Ordenação segura
    const sortFieldMap = {
      nome: 'nome',
      codigo: 'codigo',
      fornecedor: 'fornecedor',
      estoque_atual: 'estoque_atual',
      criado_em: 'criado_em'
    };
    const admin = isAdministrador(req.usuario);
    const sortCol = !admin && sort === 'estoque_atual' ? 'fornecedor' : (sortFieldMap[sort] || 'fornecedor');
    const sortDir = order.toLowerCase() === 'desc' ? 'DESC' : 'ASC';

    params.push(limit, offset);
    const sql = `
      SELECT id, codigo, nome, fornecedor, contagem_em_pecas, ${admin ? 'estoque_atual,' : ''} criado_em, atualizado_em
      FROM produtos
      ${whereClauses}
      ORDER BY ${sortCol} ${sortDir}, codigo ASC
      LIMIT $${params.length - 1} OFFSET $${params.length}
    `;

    const result = await query(sql, params);

    res.json({
      success: true,
      data: {
        produtos: serializeProdutos(result.rows, req.usuario),
        pagination: {
          page: Number(page),
          limit: Number(limit),
          total,
          totalPages
        }
      }
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/produtos/fornecedores
 * Lista fornecedores / produtores únicos da empresa com produtos ativos
 */
async function listarFornecedores(req, res, next) {
  try {
    const result = await query(
      `SELECT DISTINCT fornecedor
       FROM produtos
       WHERE empresa_id = $1 AND ativo = TRUE
       ORDER BY fornecedor ASC`,
      [req.empresaId]
    );

    res.json({
      success: true,
      data: {
        fornecedores: result.rows.map((r) => r.fornecedor)
      }
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/produtos
 * Cria um produto (administrador only)
 */
async function criar(req, res, next) {
  try {
    const { codigo, nome, fornecedor, estoque_atual = 0, contagem_em_pecas = false } = req.body;

    const produto = await withTransaction(async (client) => {
      const inativo = await buscarProdutoInativoPorCodigo(client, req.empresaId, codigo.trim());
      if (inativo) throw erroProdutoInativoExiste(inativo);

      const result = await client.query(
        `INSERT INTO produtos (empresa_id, codigo, nome, fornecedor, estoque_atual, contagem_em_pecas)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, codigo, nome, fornecedor, estoque_atual, contagem_em_pecas, criado_em, atualizado_em`,
        [req.empresaId, codigo.trim(), nome.trim(), fornecedor.trim(), parseInt(estoque_atual, 10) || 0, contagem_em_pecas]
      );
      const criado = result.rows[0];

      await auditService.registrar(client, req.auditContext || {}, {
        empresaId: req.empresaId,
        atorId: req.usuario.id,
        atorPapel: req.usuario.papel,
        atorRotulo: req.usuario.email,
        acao: 'produto_criado',
        entidade: 'produto',
        entidadeId: criado.id,
        dadosNovos: { codigo: criado.codigo, nome: criado.nome, fornecedor: criado.fornecedor, estoque_atual: criado.estoque_atual, contagem_em_pecas: criado.contagem_em_pecas },
        whitelistCampos: ['codigo', 'nome', 'fornecedor', 'estoque_atual', 'contagem_em_pecas'],
        eventoChave: `produto_criado_${criado.id}`
      });
      return criado;
    });

    res.status(201).json({
      success: true,
      message: 'Produto cadastrado com sucesso.',
      data: {
        produto
      }
    });
  } catch (err) {
    if (err.code === '23505') {
      return next(
        new ConflictError(
          'Já existe um produto com este código/SKU na sua empresa.',
          'CODIGO_DUPLICADO'
        )
      );
    }
    next(err);
  }
}

/**
 * PUT /api/produtos/:id
 * Edita um produto (administrador only)
 */
async function editar(req, res, next) {
  try {
    const { id } = req.params;
    const { codigo, nome, fornecedor, estoque_atual, contagem_em_pecas } = req.body;

    const produto = await withTransaction(async (client) => {
      // Buscar estado anterior
      const anteriorRes = await client.query(
        'SELECT id, codigo, nome, fornecedor, estoque_atual, contagem_em_pecas FROM produtos WHERE id = $1 AND empresa_id = $2 AND ativo = TRUE',
        [id, req.empresaId]
      );
      if (!anteriorRes || !anteriorRes.rows || anteriorRes.rows.length === 0) {
        throw new NotFoundError('Produto não encontrado ou inativo.', 'PRODUTO_NAO_ENCONTRADO');
      }
      const anterior = anteriorRes.rows[0];

      const updates = [];
      const params = [id, req.empresaId];

      if (codigo !== undefined && codigo.trim()) {
        const inativo = await buscarProdutoInativoPorCodigo(client, req.empresaId, codigo.trim());
        if (inativo) throw erroProdutoInativoExiste(inativo);

        params.push(codigo.trim());
        updates.push(`codigo = $${params.length}`);
      }
      if (nome !== undefined && nome.trim()) {
        params.push(nome.trim());
        updates.push(`nome = $${params.length}`);
      }
      if (fornecedor !== undefined && fornecedor.trim()) {
        params.push(fornecedor.trim());
        updates.push(`fornecedor = $${params.length}`);
      }
      if (estoque_atual !== undefined) {
        params.push(parseInt(estoque_atual, 10) || 0);
        updates.push(`estoque_atual = $${params.length}`);
      }
      if (contagem_em_pecas !== undefined) {
        params.push(contagem_em_pecas);
        updates.push(`contagem_em_pecas = $${params.length}`);
      }

      if (updates.length === 0) return null;

      updates.push('atualizado_em = NOW()');

      const result = await client.query(
        `UPDATE produtos
         SET ${updates.join(', ')}
         WHERE id = $1 AND empresa_id = $2 AND ativo = TRUE
         RETURNING id, codigo, nome, fornecedor, estoque_atual, contagem_em_pecas, atualizado_em`,
        params
      );

      if (result.rows.length === 0) {
        throw new NotFoundError('Produto não encontrado ou inativo.', 'PRODUTO_NAO_ENCONTRADO');
      }

      const editado = result.rows[0];

      await auditService.registrar(client, req.auditContext || {}, {
        empresaId: req.empresaId,
        atorId: req.usuario.id,
        atorPapel: req.usuario.papel,
        atorRotulo: req.usuario.email,
        acao: 'produto_editado',
        entidade: 'produto',
        entidadeId: editado.id,
        dadosAnteriores: { codigo: anterior.codigo, nome: anterior.nome, fornecedor: anterior.fornecedor, estoque_atual: anterior.estoque_atual, contagem_em_pecas: anterior.contagem_em_pecas },
        dadosNovos: { codigo: editado.codigo, nome: editado.nome, fornecedor: editado.fornecedor, estoque_atual: editado.estoque_atual, contagem_em_pecas: editado.contagem_em_pecas },
        whitelistCampos: ['codigo', 'nome', 'fornecedor', 'estoque_atual', 'contagem_em_pecas'],
        eventoChave: `produto_editado_${editado.id}`
      });
      return editado;
    });

    if (!produto) {
      return res.json({ success: true, message: 'Nenhuma alteração enviada.' });
    }

    res.json({
      success: true,
      message: 'Produto atualizado com sucesso.',
      data: {
        produto
      }
    });
  } catch (err) {
    if (err.code === '23505') {
      return next(
        new ConflictError('Já existe outro produto cadastrado com este código/SKU.', 'CODIGO_DUPLICADO')
      );
    }
    next(err);
  }
}

/**
 * POST /api/produtos/:id/reativar
 * Reativa um produto excluído (soft delete), mantendo o mesmo id e o histórico (gestor only)
 */
async function reativar(req, res, next) {
  try {
    const { id } = req.params;

    const produto = await withTransaction(async (client) => {
      const atualRes = await client.query(
        'SELECT id, codigo, nome, fornecedor, ativo FROM produtos WHERE id = $1 AND empresa_id = $2 FOR UPDATE',
        [id, req.empresaId]
      );
      if (atualRes.rows.length === 0) {
        throw new NotFoundError('Produto não encontrado.', 'PRODUTO_NAO_ENCONTRADO');
      }
      const anterior = atualRes.rows[0];
      if (anterior.ativo) {
        throw new ConflictError('Este produto já está ativo.', 'PRODUTO_JA_ATIVO');
      }

      const result = await client.query(
        `UPDATE produtos
         SET ativo = TRUE, atualizado_por = $3, atualizado_em = NOW()
         WHERE id = $1 AND empresa_id = $2 AND ativo = FALSE
         RETURNING id, codigo, nome, fornecedor, estoque_atual, contagem_em_pecas, atualizado_em`,
        [id, req.empresaId, req.usuario.id]
      );
      if (result.rows.length === 0) {
        throw new ConflictError('Este produto já está ativo.', 'PRODUTO_JA_ATIVO');
      }
      const reativado = result.rows[0];

      await auditService.registrar(client, req.auditContext || {}, {
        empresaId: req.empresaId,
        atorId: req.usuario.id,
        atorPapel: req.usuario.papel,
        atorRotulo: req.usuario.email,
        acao: 'produto_reativado',
        entidade: 'produto',
        entidadeId: reativado.id,
        dadosAnteriores: { codigo: anterior.codigo, nome: anterior.nome, fornecedor: anterior.fornecedor, ativo: false },
        dadosNovos: { ativo: true },
        whitelistCampos: ['codigo', 'nome', 'fornecedor', 'ativo'],
        eventoChave: `produto_reativado_${reativado.id}`
      });
      return reativado;
    });

    res.json({
      success: true,
      message: 'Produto reativado com sucesso.',
      data: { produto }
    });
  } catch (err) {
    next(err);
  }
}

/**
 * DELETE /api/produtos/:id
 * Soft delete — desativa o produto (administrador only)
 */
async function desativar(req, res, next) {
  try {
    const { id } = req.params;

    await withTransaction(async (client) => {
      // Buscar estado anterior para auditoria
      const anteriorRes = await client.query(
        'SELECT id, codigo, nome, fornecedor FROM produtos WHERE id = $1 AND empresa_id = $2 AND ativo = TRUE',
        [id, req.empresaId]
      );
      if (!anteriorRes || !anteriorRes.rows || anteriorRes.rows.length === 0) {
        throw new NotFoundError('Produto não encontrado.', 'PRODUTO_NAO_ENCONTRADO');
      }
      const anterior = anteriorRes.rows[0];

      await client.query(
        `UPDATE produtos
         SET ativo = FALSE, atualizado_em = NOW()
         WHERE id = $1 AND empresa_id = $2 AND ativo = TRUE`,
        [id, req.empresaId]
      );

      await auditService.registrar(client, req.auditContext || {}, {
        empresaId: req.empresaId,
        atorId: req.usuario.id,
        atorPapel: req.usuario.papel,
        atorRotulo: req.usuario.email,
        acao: 'produto_desativado',
        entidade: 'produto',
        entidadeId: anterior.id,
        dadosAnteriores: { codigo: anterior.codigo, nome: anterior.nome, fornecedor: anterior.fornecedor, ativo: true },
        dadosNovos: { ativo: false },
        whitelistCampos: ['codigo', 'nome', 'fornecedor', 'ativo'],
        eventoChave: `produto_desativado_${anterior.id}`
      });
    });

    res.json({
      success: true,
      message: 'Produto desativado com sucesso.'
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/produtos/importar
 * Importa catálogo de produtos com transação segura
 */
async function importar(req, res, next) {
  try {
    const { produtos, modo = 'mesclar' } = req.body;

    const processados = await withTransaction(async (client) => {
      if (modo === 'substituir') {
        await client.query(
          'UPDATE produtos SET ativo = FALSE, atualizado_em = NOW() WHERE empresa_id = $1',
          [req.empresaId]
        );
      }

      let total = 0;
      for (const p of produtos) {
        await client.query(
          `INSERT INTO produtos (empresa_id, codigo, nome, fornecedor, estoque_atual, ativo, atualizado_em)
           VALUES ($1, $2, $3, $4, COALESCE($5::int, 0), TRUE, NOW())
           ON CONFLICT (empresa_id, codigo) DO UPDATE SET
             nome = EXCLUDED.nome,
             fornecedor = EXCLUDED.fornecedor,
             estoque_atual = CASE WHEN $5::int IS NULL THEN produtos.estoque_atual ELSE EXCLUDED.estoque_atual END,
             ativo = TRUE,
             atualizado_em = NOW()`,
          // estoque_atual ausente = não informado: preserva o saldo de produto existente (novo fica com 0)
          [req.empresaId, p.codigo.trim(), p.nome.trim(), p.fornecedor.trim(), p.estoque_atual ?? null]
        );
        total++;
      }
      return total;
    });

    // Auditoria: importação de catálogo finalizada
    try {
      await auditService.registrarForaDaTransacao(req.auditContext || {}, {
        empresaId: req.empresaId,
        atorId: req.usuario.id,
        atorPapel: req.usuario.papel,
        atorRotulo: req.usuario.email,
        acao: 'catalogo_importado',
        entidade: 'produto',
        resultado: 'sucesso',
        metadados: { modo, total_processados: processados },
        eventoChave: `catalogo_importado_${Date.now()}`
      });
    } catch { /* Auditoria não deve bloquear resposta */ }

    res.json({
      success: true,
      message: `${processados} produto(s) importado(s) com sucesso no modo '${modo}'.`,
      data: {
        totalProcessados: processados,
        modo
      }
    });
  } catch (err) {
    next(err);
  }
}

module.exports = { listar, listarFornecedores, criar, editar, desativar, reativar, importar };

const { query } = require('../config/db');
const { serializeAuditLog, serializeAuditLogs } = require('../serializers/auditSerializer');

/**
 * Sanitiza valores contra CSV Formula Injection (OWASP)
 */
function sanitizeCsvValue(val) {
  if (val === null || val === undefined) return '';
  let str = String(val);
  // Se começar com caracteres interpretados como fórmulas por Excel/Calc, neutraliza com apóstrofo
  if (/^[=+\-@\t\r]/.test(str)) {
    str = "'" + str;
  }
  // Se contiver aspas duplas, vírgulas ou quebra de linha, envolve em aspas duplas escapadas
  if (/[",;\n\r]/.test(str)) {
    str = `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

const FUSO = 'America/Sao_Paulo';
const DIA_SEM_HORARIO = /^\d{4}-\d{2}-\d{2}$/;

function ehSuperAdmin(usuario) {
  return String(usuario?.papel || '').toLowerCase() === 'super_admin';
}

/**
 * Monta condições SQL e parâmetros parametrizados dinamicamente
 */
function buildQueryFilters(usuario, filtros = {}) {
  const whereClauses = [];
  const params = [];

  if (ehSuperAdmin(usuario)) {
    // O Super Admin vê apenas a trilha da plataforma. Logs de tenant só pela sessão de auditoria
    // (/api/auditoria/sessoes/:id/logs, com motivo registrado).
    whereClauses.push(`escopo IN ('plataforma', 'seguranca') AND empresa_id IS NULL`);
  } else {
    // Multi-tenancy: sempre restrito à empresa do usuário.
    params.push(usuario.empresa_id);
    whereClauses.push(`escopo = 'empresa' AND empresa_id = $${params.length}`);
  }

  // Dia sem horário (AAAA-MM-DD) vale no fuso America/Sao_Paulo, como a cobertura semanal:
  // "de 01/12 a 01/12" cobre das 00:00 às 24:00 de lá, não do dia em UTC.
  if (filtros.data_inicio) {
    if (DIA_SEM_HORARIO.test(filtros.data_inicio)) {
      params.push(filtros.data_inicio);
      whereClauses.push(`criado_em >= ($${params.length}::date::timestamp AT TIME ZONE '${FUSO}')`);
    } else {
      params.push(new Date(filtros.data_inicio).toISOString());
      whereClauses.push(`criado_em >= $${params.length}`);
    }
  }

  if (filtros.data_fim) {
    if (DIA_SEM_HORARIO.test(filtros.data_fim)) {
      params.push(filtros.data_fim);
      whereClauses.push(`criado_em < (($${params.length}::date + 1)::timestamp AT TIME ZONE '${FUSO}')`);
    } else {
      params.push(new Date(filtros.data_fim).toISOString());
      whereClauses.push(`criado_em <= $${params.length}`);
    }
  }

  if (filtros.ator_id) {
    params.push(filtros.ator_id);
    whereClauses.push(`ator_id = $${params.length}`);
  }

  if (filtros.acao) {
    params.push(filtros.acao);
    whereClauses.push(`acao = $${params.length}`);
  }

  if (filtros.entidade) {
    params.push(filtros.entidade);
    whereClauses.push(`entidade = $${params.length}`);
  }

  if (filtros.resultado) {
    params.push(filtros.resultado);
    whereClauses.push(`resultado = $${params.length}`);
  }

  if (filtros.search) {
    params.push(`%${filtros.search}%`);
    const idx = params.length;
    whereClauses.push(`(ator_rotulo ILIKE $${idx} OR acao ILIKE $${idx} OR motivo ILIKE $${idx})`);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  return { whereSql, params };
}

/**
 * GET /api/atividades — Listagem paginada com filtros
 */
async function listar(req, res, next) {
  try {
    const { page = 1, limit = 20, ...filtros } = req.query;
    const offset = (Number(page) - 1) * Number(limit);

    const { whereSql, params } = buildQueryFilters(req.usuario, filtros);

    // Contagem total
    const countQuery = `SELECT COUNT(*) as total FROM audit_logs ${whereSql}`;
    const countResult = await query(countQuery, params);
    const total = parseInt(countResult.rows[0]?.total || '0', 10);

    // Busca paginada
    const listParams = [...params, Number(limit), offset];
    const listQuery = `
      SELECT * FROM audit_logs
      ${whereSql}
      ORDER BY criado_em DESC, id DESC
      LIMIT $${listParams.length - 1} OFFSET $${listParams.length}
    `;
    const listResult = await query(listQuery, listParams);

    const atividades = serializeAuditLogs(listResult.rows);

    return res.json({
      success: true,
      data: {
        atividades,
        pagination: {
          total,
          page: Number(page),
          limit: Number(limit),
          totalPages: Math.ceil(total / Number(limit))
        }
      }
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/atividades/:id — Detalhe completo de um registro de auditoria
 */
async function obterPorId(req, res, next) {
  try {
    const { id } = req.params;
    const result = ehSuperAdmin(req.usuario)
      ? await query(
        `SELECT * FROM audit_logs WHERE id = $1 AND escopo IN ('plataforma', 'seguranca') AND empresa_id IS NULL`,
        [id]
      )
      : await query(
        `SELECT * FROM audit_logs WHERE id = $1 AND escopo = 'empresa' AND empresa_id = $2`,
        [id, req.usuario.empresa_id]
      );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Registro de atividade não encontrado.',
        code: 'LOG_NAO_ENCONTRADO'
      });
    }

    const log = result.rows[0];

    return res.json({
      success: true,
      data: serializeAuditLog(log)
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/atividades/exportacoes — Exportação CSV sanitizada contra injeção de fórmulas
 */
async function exportar(req, res, next) {
  try {
    const filtros = req.body || {};
    const { whereSql, params } = buildQueryFilters(req.usuario, filtros);

    // Limite preventivo de 5000 registros para exportação em streaming seguro
    const exportQuery = `
      SELECT * FROM audit_logs
      ${whereSql}
      ORDER BY criado_em DESC, id DESC
      LIMIT 5000
    `;
    const result = await query(exportQuery, params);

    const cabecalho = [
      'ID',
      'Data e Hora (ISO)',
      'Escopo',
      'Acao',
      'Entidade',
      'ID Entidade',
      'Resultado',
      'Ator Tipo',
      'Ator Nome',
      'Ator Papel',
      'IP',
      'Request ID',
      'Motivo'
    ];

    const linhas = [cabecalho.map(sanitizeCsvValue).join(';')];

    for (const log of result.rows) {
      const linha = [
        sanitizeCsvValue(log.id),
        sanitizeCsvValue(log.criado_em instanceof Date ? log.criado_em.toISOString() : log.criado_em),
        sanitizeCsvValue(log.escopo),
        sanitizeCsvValue(log.acao),
        sanitizeCsvValue(log.entidade),
        sanitizeCsvValue(log.entidade_id),
        sanitizeCsvValue(log.resultado),
        sanitizeCsvValue(log.ator_tipo),
        sanitizeCsvValue(log.ator_rotulo),
        sanitizeCsvValue(log.ator_papel),
        sanitizeCsvValue(log.ip),
        sanitizeCsvValue(log.request_id),
        sanitizeCsvValue(log.motivo)
      ];
      linhas.push(linha.join(';'));
    }

    const csvContent = '\uFEFF' + linhas.join('\r\n');
    const hoje = new Date().toLocaleDateString('en-CA', { timeZone: FUSO }); // AAAA-MM-DD
    const filename = `auditoria_atividades_${hoje}.csv`;

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.status(200).send(csvContent);
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listar,
  obterPorId,
  exportar,
  sanitizeCsvValue,
  buildQueryFilters
};

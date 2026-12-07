// Rodada de correções do backend (achados 4, 8, 9, 11, 19): testes com banco simulado.
// Os testes equivalentes contra Postgres real ficam em rodadaBackendPostgres.test.js.
const mockClientQuery = jest.fn();
const mockClient = { query: mockClientQuery, release: jest.fn() };
const mockDbQuery = jest.fn();

jest.mock('../src/config/db', () => ({
  query: (...args) => mockDbQuery(...args),
  getClient: jest.fn(async () => mockClient),
  pool: { connect: jest.fn() }
}));

const usuariosController = require('../src/controllers/usuariosController');
const authController = require('../src/controllers/authController');
const atividadesController = require('../src/controllers/atividadesController');
const errorHandler = require('../src/middlewares/errorHandler');
const { sanitizarObjeto } = require('../src/services/auditService');

const chamar = (fn, req) =>
  new Promise((resolve) => {
    const res = {
      statusCode: 200,
      headers: {},
      status(code) { this.statusCode = code; return this; },
      setHeader(nome, valor) { this.headers[nome] = valor; },
      json(body) { resolve({ status: this.statusCode, body }); return this; },
      send(body) { resolve({ status: this.statusCode, body, headers: this.headers }); return this; }
    };
    fn(req, res, (erro) => resolve({ erro }));
  });

const reqAdmin = (extra = {}) => ({
  empresaId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  usuario: { id: '11111111-1111-4111-8111-111111111111', papel: 'administrador', email: 'adm@teste.invalid' },
  auditContext: {},
  ...extra
});

const ALVO = '22222222-2222-4222-8222-222222222222';

beforeEach(() => {
  jest.clearAllMocks();
});

describe('Achado 4 — admin de empresa não altera super_admin', () => {
  // UPDATE sem linha afetada: é o que o Postgres devolve quando o alvo é super_admin.
  const bancoSemLinhaNoUpdate = () => {
    mockClientQuery.mockImplementation(async (sql) => {
      if (/^\s*SELECT id, papel FROM usuarios/.test(sql)) return { rows: [{ id: ALVO, papel: 'super_admin' }] };
      if (/^\s*SELECT papel, ativo FROM usuarios/.test(sql)) return { rows: [{ papel: 'super_admin', ativo: true }] };
      return { rows: [] };
    });
  };
  const updatesDeUsuarios = () =>
    mockClientQuery.mock.calls.map(([sql]) => String(sql)).filter((sql) => /UPDATE usuarios/.test(sql));

  it('editar: o UPDATE exclui super_admin e a resposta é 404', async () => {
    bancoSemLinhaNoUpdate();
    const r = await chamar(usuariosController.editar, reqAdmin({ params: { id: ALVO }, body: { nome: 'Novo nome' } }));
    expect(r.erro.statusCode).toBe(404);
    expect(r.erro.code).toBe('USUARIO_NAO_ENCONTRADO');
    expect(updatesDeUsuarios()).toHaveLength(1);
    expect(updatesDeUsuarios()[0]).toMatch(/papel <> 'super_admin'/);
  });

  it('alternarStatus: o UPDATE exclui super_admin e a resposta é 404', async () => {
    bancoSemLinhaNoUpdate();
    const r = await chamar(usuariosController.alternarStatus, reqAdmin({ params: { id: ALVO }, body: { ativo: false } }));
    expect(r.erro.statusCode).toBe(404);
    expect(updatesDeUsuarios()[0]).toMatch(/papel <> 'super_admin'/);
    expect(mockClientQuery.mock.calls.some(([sql]) => /UPDATE refresh_tokens/.test(String(sql)))).toBe(false);
  });

  it('resetarSenha: o UPDATE exclui super_admin, 404 e nenhum token é revogado', async () => {
    bancoSemLinhaNoUpdate();
    const r = await chamar(usuariosController.resetarSenha, reqAdmin({ params: { id: ALVO }, body: { novaSenhaTemporaria: 'Temporaria#1234' } }));
    expect(r.erro.statusCode).toBe(404);
    expect(updatesDeUsuarios()[0]).toMatch(/papel <> 'super_admin'/);
    expect(mockClientQuery.mock.calls.some(([sql]) => /UPDATE refresh_tokens/.test(String(sql)))).toBe(false);
    expect(mockClientQuery.mock.calls.map(([sql]) => String(sql))).toContain('ROLLBACK');
  });
});

describe('Achado 8 — auditoria preserva datas', () => {
  it('Date vira ISO (inclusive aninhado) em vez de sumir', () => {
    const limpo = sanitizarObjeto({
      trial_expira_em: new Date('2026-12-10T12:00:00.000Z'),
      nome: 'Empresa',
      aninhado: { excluida_em: new Date('2026-01-05T03:00:00.000Z') },
      lista: [new Date('2026-02-01T00:00:00.000Z')]
    });
    expect(limpo.trial_expira_em).toBe('2026-12-10T12:00:00.000Z');
    expect(limpo.aninhado.excluida_em).toBe('2026-01-05T03:00:00.000Z');
    expect(limpo.lista).toEqual(['2026-02-01T00:00:00.000Z']);
  });

  it('Date inválida vira null e não derruba a auditoria', () => {
    expect(sanitizarObjeto({ criado_em: new Date('nao-e-data') })).toEqual({ criado_em: null });
  });
});

describe('Achado 9 — datas no fuso de São Paulo', () => {
  it('filtro de dia sem horário usa America/Sao_Paulo no SQL e passa só a data', () => {
    const { whereSql, params } = atividadesController.buildQueryFilters(
      { papel: 'administrador', empresa_id: 'e1' },
      { data_inicio: '2026-12-01', data_fim: '2026-12-01' }
    );
    expect(params).toEqual(['e1', '2026-12-01', '2026-12-01']);
    expect(whereSql).toContain("$2::date::timestamp AT TIME ZONE 'America/Sao_Paulo'");
    expect(whereSql).toContain("($3::date + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo'");
  });

  it('filtro com horário continua um instante ISO', () => {
    const { whereSql, params } = atividadesController.buildQueryFilters(
      { papel: 'administrador', empresa_id: 'e1' },
      { data_inicio: '2026-12-01T10:00:00Z', data_fim: '2026-12-01T12:00:00Z' }
    );
    expect(params).toEqual(['e1', '2026-12-01T10:00:00.000Z', '2026-12-01T12:00:00.000Z']);
    expect(whereSql).not.toContain('America/Sao_Paulo');
  });

  it('nome do Excel usa a data de São Paulo: 22:30 de 01/12 em SP (01:30 UTC de 02/12) é 01_12_2026', async () => {
    jest.resetModules();
    jest.doMock('../src/services/excel', () => ({ gerarExcelContagem: jest.fn(async () => Buffer.from('xlsx')) }));
    const { excelContagem } = require('../src/controllers/relatoriosController');
    mockDbQuery
      .mockResolvedValueOnce({ rows: [{ id: 'c1', tipo: 'geral', status: 'finalizada', finalizado_em: new Date('2026-12-02T01:30:00.000Z') }] })
      .mockResolvedValueOnce({ rows: [{ fornecedor: 'F', codigo: 'A', nome: 'A', diferenca: -1, quantidade_contada: 1, estoque_referencia: 2 }] });
    const r = await chamar(excelContagem, reqAdmin({ params: { id: 'c1' } }));
    expect(r.erro).toBeUndefined();
    expect(r.headers['Content-Disposition']).toContain('diferenca_estoque_01_12_2026.xlsx');
    jest.dontMock('../src/services/excel');
  });
});

describe('Achado 11 — erros do multer', () => {
  const responder = (err) => {
    const res = {
      statusCode: 0,
      body: null,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; }
    };
    errorHandler(err, { method: 'POST', originalUrl: '/api/estoque/upload-pdf' }, res, () => {});
    return res;
  };

  it('LIMIT_FILE_SIZE vira 413 com mensagem clara', () => {
    const erro = Object.assign(new Error('File too large'), { name: 'MulterError', code: 'LIMIT_FILE_SIZE' });
    const res = responder(erro);
    expect(res.statusCode).toBe(413);
    expect(res.body.code).toBe('ARQUIVO_MUITO_GRANDE');
    expect(res.body.message).toMatch(/10 MB/);
    expect(res.body.success).toBe(false);
  });

  it('outros MulterError viram 400 sem vazar o texto interno', () => {
    const erro = Object.assign(new Error('Unexpected field internal'), { name: 'MulterError', code: 'LIMIT_UNEXPECTED_FILE' });
    const res = responder(erro);
    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('UPLOAD_INVALIDO');
    expect(JSON.stringify(res.body)).not.toMatch(/internal/);
  });
});

describe('Achado 19 — reuso de refresh token invalida os access tokens', () => {
  it('token já revogado: versao_sessao sobe na mesma transação, antes do COMMIT', async () => {
    const usuarioId = '33333333-3333-4333-8333-333333333333';
    mockClientQuery.mockImplementation(async (sql) => {
      if (/FROM refresh_tokens rt/.test(sql)) {
        return {
          rows: [{
            id: 'rt1', usuario_id: usuarioId, revogado: true, expira_em: new Date(Date.now() + 3600e3),
            empresa_id: 'e1', papel: 'funcionario', nome: 'N', email: 'n@teste.invalid', ativo: true,
            must_change_password: false, versao_sessao: 3, status: 'ativa', plano: 'ativo',
            trial_expira_em: null, excluida_em: null
          }]
        };
      }
      return { rows: [] };
    });
    mockDbQuery.mockRejectedValue(new Error('auditoria fora da transação indisponível'));

    const r = await chamar(authController.refresh, { body: { refreshToken: 'x'.repeat(64) }, auditContext: {} });

    expect(r.erro.code).toBe('SESSAO_COMPROMETIDA');
    const sqls = mockClientQuery.mock.calls.map(([sql]) => String(sql));
    const iBump = sqls.findIndex((s) => /UPDATE usuarios SET versao_sessao = versao_sessao \+ 1 WHERE id = \$1/.test(s));
    const iCommit = sqls.indexOf('COMMIT');
    expect(iBump).toBeGreaterThan(-1);
    expect(iCommit).toBeGreaterThan(iBump);
    expect(mockClientQuery.mock.calls[iBump][1]).toEqual([usuarioId]);
  });
});

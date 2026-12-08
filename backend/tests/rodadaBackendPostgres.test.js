const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

// Rodada de correções do backend contra um Postgres real (achados 4, 5, 8, 9 e 19).
// Só roda com TEST_DATABASE_URL apontando para um banco de TESTE descartável (nome com "test").
let mockPool;
jest.mock('../src/config/db', () => ({
  query: (...args) => mockPool.query(...args),
  getClient: () => mockPool.connect(),
  pool: { connect: () => mockPool.connect() }
}));

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

integration('Rodada do backend — Postgres real', () => {
  const sufixo = Date.now();
  const empresasDaFixture = [];
  let usuariosController;
  let contagensController;
  let atividadesController;
  let authController;
  let auditService;
  let empresaId;
  let adminId;
  let superAdminId;
  let funcionarioId;

  const chamar = (fn, req) =>
    new Promise((resolve) => {
      const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { resolve({ status: this.statusCode, body }); return this; }
      };
      fn(req, res, (erro) => resolve({ erro }));
    });

  const reqAdmin = (extra = {}) => ({
    empresaId,
    usuario: { id: adminId, papel: 'administrador', email: `adm-${sufixo}@pg.invalid`, empresa_id: empresaId },
    auditContext: {},
    ...extra
  });

  const usuario = async (id) => (await mockPool.query('SELECT * FROM usuarios WHERE id = $1', [id])).rows[0];

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (!/test|teste/i.test(new URL(url).pathname)) {
      throw new Error('TEST_DATABASE_URL precisa apontar para um banco de teste (nome com "test" ou "teste").');
    }
    mockPool = new Pool({ connectionString: url, max: 5 });
    await mockPool.query(fs.readFileSync(path.join(__dirname, '../sql/schema.sql'), 'utf8'));
    await require('../src/scripts/migrate').runMigrations();

    empresaId = (await mockPool.query(
      "INSERT INTO empresas(nome, email_contato) VALUES('Rodada backend', $1) RETURNING id",
      [`rodada-${sufixo}@teste.invalid`]
    )).rows[0].id;
    empresasDaFixture.push(empresaId);
    const novoUsuario = async (papel, tag) =>
      (await mockPool.query(
        "INSERT INTO usuarios(empresa_id, nome, email, senha_hash, papel) VALUES($1, $2, $3, 'hash-original', $4) RETURNING id",
        [empresaId, `${papel} ${tag}`, `${tag}-${sufixo}@teste.invalid`, papel]
      )).rows[0].id;
    adminId = await novoUsuario('administrador', 'adm');
    superAdminId = await novoUsuario('super_admin', 'sa');
    funcionarioId = await novoUsuario('funcionario', 'func');

    usuariosController = require('../src/controllers/usuariosController');
    contagensController = require('../src/controllers/contagensController');
    atividadesController = require('../src/controllers/atividadesController');
    authController = require('../src/controllers/authController');
    auditService = require('../src/services/auditService');
  });

  afterAll(async () => {
    if (!mockPool) return;
    try {
      await mockPool.query('DELETE FROM audit_logs WHERE empresa_id = ANY($1::uuid[]) OR empresa_afetada_id = ANY($1::uuid[])', [empresasDaFixture]);
      // Contagens antes da empresa: o SET NULL de contado_por não pode cruzar com a cascata dos itens.
      await mockPool.query('DELETE FROM contagens WHERE empresa_id = ANY($1::uuid[])', [empresasDaFixture]);
      await mockPool.query('DELETE FROM empresas WHERE id = ANY($1::uuid[])', [empresasDaFixture]);
    } finally {
      await mockPool.end();
    }
  });

  describe('achado 4 — super_admin da mesma empresa fica intocado', () => {
    it('editar, desativar e redefinir senha dão 404 e não mudam nada', async () => {
      const antes = await usuario(superAdminId);

      const editar = await chamar(usuariosController.editar, reqAdmin({ params: { id: superAdminId }, body: { nome: 'Invadido', papel: 'funcionario' } }));
      expect(editar.erro.statusCode).toBe(404);

      const status = await chamar(usuariosController.alternarStatus, reqAdmin({ params: { id: superAdminId }, body: { ativo: false } }));
      expect(status.erro.statusCode).toBe(404);

      const reset = await chamar(usuariosController.resetarSenha, reqAdmin({ params: { id: superAdminId }, body: { novaSenhaTemporaria: 'Temporaria#1234' } }));
      expect(reset.erro.statusCode).toBe(404);

      const depois = await usuario(superAdminId);
      expect(depois.papel).toBe('super_admin');
      expect(depois.nome).toBe(antes.nome);
      expect(depois.ativo).toBe(true);
      expect(depois.senha_hash).toBe('hash-original');
      expect(depois.versao_sessao).toBe(antes.versao_sessao);
    });

    it('funcionário comum continua editável, desativável e com senha redefinível', async () => {
      const editar = await chamar(usuariosController.editar, reqAdmin({ params: { id: funcionarioId }, body: { nome: 'Func renomeado' } }));
      expect(editar.erro).toBeUndefined();
      expect(editar.body.data.usuario.nome).toBe('Func renomeado');

      const reset = await chamar(usuariosController.resetarSenha, reqAdmin({ params: { id: funcionarioId }, body: { novaSenhaTemporaria: 'Temporaria#1234' } }));
      expect(reset.erro).toBeUndefined();
      const depoisReset = await usuario(funcionarioId);
      expect(depoisReset.senha_hash).not.toBe('hash-original');
      expect(depoisReset.must_change_password).toBe(true);
      expect(depoisReset.versao_sessao).toBe(2);

      const desativar = await chamar(usuariosController.alternarStatus, reqAdmin({ params: { id: funcionarioId }, body: { ativo: false } }));
      expect(desativar.erro).toBeUndefined();
      expect((await usuario(funcionarioId)).ativo).toBe(false);
      await chamar(usuariosController.alternarStatus, reqAdmin({ params: { id: funcionarioId }, body: { ativo: true } }));
    });
  });

  describe('achado 5 — limpar quantidade conta como atividade da pausa de 30 min', () => {
    it('salvar quantidade null grava contado_em = agora (não NULL) e a pausa não dispara', async () => {
      const produtoId = (await mockPool.query(
        "INSERT INTO produtos(empresa_id, codigo, nome, fornecedor, estoque_atual) VALUES($1, $2, 'Queijo', 'Queijaria', 10) RETURNING id",
        [empresaId, `LIMPAR-${sufixo}`]
      )).rows[0].id;
      const contagemId = (await mockPool.query(
        "INSERT INTO contagens(empresa_id, iniciado_em) VALUES($1, NOW() - INTERVAL '3 hours') RETURNING id",
        [empresaId]
      )).rows[0].id;
      const fornecedorId = (await mockPool.query(
        "INSERT INTO contagem_fornecedores(contagem_id, fornecedor) VALUES($1, 'Queijaria') RETURNING id",
        [contagemId]
      )).rows[0].id;
      // Item contado há 10 minutos: é a última atividade da sessão.
      const itemId = (await mockPool.query(
        `INSERT INTO contagem_itens(contagem_fornecedor_id, produto_id, codigo, nome, estoque_referencia, quantidade_contada, contado_em)
         VALUES($1, $2, 'L', 'Queijo', 10, 4, NOW() - INTERVAL '10 minutes') RETURNING id`,
        [fornecedorId, produtoId]
      )).rows[0].id;

      const limpar = await chamar(contagensController.salvarProgresso, reqAdmin({
        params: { id: contagemId },
        body: { fornecedor: 'Queijaria', itens: [{ produto_id: produtoId, quantidade_contada: null }] }
      }));
      expect(limpar.erro).toBeUndefined();

      const item = (await mockPool.query(
        "SELECT quantidade_contada, contado_em, (contado_em > NOW() - INTERVAL '1 minute') AS recente FROM contagem_itens WHERE id = $1",
        [itemId]
      )).rows[0];
      expect(item.quantidade_contada).toBeNull();
      expect(item.contado_em).not.toBeNull();
      expect(item.recente).toBe(true);

      // Sem o ajuste, a última atividade voltava ao início da sessão (3 h atrás) e este segundo salvamento recebia 409.
      const segundo = await chamar(contagensController.salvarProgresso, reqAdmin({
        params: { id: contagemId },
        body: { fornecedor: 'Queijaria', itens: [{ produto_id: produtoId, quantidade_contada: 7 }] }
      }));
      expect(segundo.erro).toBeUndefined();
      expect((await mockPool.query('SELECT quantidade_contada FROM contagem_itens WHERE id = $1', [itemId])).rows[0].quantidade_contada).toBe(7);
    });
  });

  describe('achado 8 — auditoria grava datas como ISO', () => {
    it('dadosAnteriores/dadosNovos com Date aparecem no log', async () => {
      const chave = `empresa_atualizada_${sufixo}`;
      await auditService.registrar(mockPool, {}, {
        empresaId,
        atorId: adminId,
        atorPapel: 'administrador',
        atorRotulo: 'adm@teste.invalid',
        acao: 'empresa_atualizada',
        entidade: 'empresa',
        entidadeId: empresaId,
        dadosAnteriores: { trial_expira_em: new Date('2026-12-10T12:00:00.000Z') },
        dadosNovos: { trial_expira_em: new Date('2027-01-10T12:00:00.000Z') },
        eventoChave: chave
      });
      const linha = (await mockPool.query('SELECT dados_anteriores, dados_novos FROM audit_logs WHERE evento_chave = $1', [chave])).rows[0];
      expect(linha.dados_anteriores).toEqual({ trial_expira_em: '2026-12-10T12:00:00.000Z' });
      expect(linha.dados_novos).toEqual({ trial_expira_em: '2027-01-10T12:00:00.000Z' });
    });
  });

  describe('achado 9 — filtro de dia da auditoria no fuso de São Paulo', () => {
    it('dia 01/12 cobre 00:00–24:00 de São Paulo (03:00Z até 03:00Z do dia seguinte)', async () => {
      const inserir = (instante, tag) => mockPool.query(
        `INSERT INTO audit_logs(escopo, empresa_id, ator_tipo, ator_id, acao, entidade, resultado, request_id, operacao_id, evento_chave, criado_em)
         VALUES('empresa', $1, 'usuario_empresa', $2, $3, 'teste', 'sucesso', gen_random_uuid(), gen_random_uuid(), $3, $4)`,
        [empresaId, adminId, `fuso_${tag}_${sufixo}`, instante]
      );
      await inserir('2026-12-01T02:59:00Z', 'antes'); // 30/11 23:59 em SP
      await inserir('2026-12-01T03:00:00Z', 'inicio'); // 01/12 00:00 em SP
      await inserir('2026-12-02T02:59:00Z', 'fim'); // 01/12 23:59 em SP
      await inserir('2026-12-02T03:00:00Z', 'depois'); // 02/12 00:00 em SP

      const { whereSql, params } = atividadesController.buildQueryFilters(
        { papel: 'administrador', empresa_id: empresaId },
        { data_inicio: '2026-12-01', data_fim: '2026-12-01', acao: undefined }
      );
      const acoes = (await mockPool.query(`SELECT acao FROM audit_logs ${whereSql} ORDER BY criado_em`, params)).rows.map((r) => r.acao);
      expect(acoes).toEqual([`fuso_inicio_${sufixo}`, `fuso_fim_${sufixo}`]);
    });
  });

  describe('achado 19 — reuso de refresh token', () => {
    it('token já usado revoga os tokens e sobe versao_sessao do usuário', async () => {
      const { gerarRefreshToken, hashToken } = require('../src/config/jwt');
      const { token, expiraEm } = gerarRefreshToken();
      await mockPool.query(
        'INSERT INTO refresh_tokens(usuario_id, token_hash, expira_em, revogado) VALUES($1, $2, $3, TRUE)',
        [funcionarioId, hashToken(token), expiraEm]
      );
      const antes = (await usuario(funcionarioId)).versao_sessao;

      const r = await chamar(authController.refresh, { body: { refreshToken: token }, auditContext: {} });

      expect(r.erro.code).toBe('SESSAO_COMPROMETIDA');
      expect((await usuario(funcionarioId)).versao_sessao).toBe(antes + 1);
      const abertos = (await mockPool.query('SELECT count(*)::int AS n FROM refresh_tokens WHERE usuario_id = $1 AND revogado = FALSE', [funcionarioId])).rows[0].n;
      expect(abertos).toBe(0);
    });
  });

  describe('último administrador sob concorrência', () => {
    // Empresa própria com exatamente dois admins ativos, para não mexer na fixture dos outros testes.
    const criarEmpresaComDoisAdmins = async () => {
      const tag = `${sufixo}-${Math.random().toString(36).slice(2, 8)}`;
      const id = (await mockPool.query(
        "INSERT INTO empresas(nome, email_contato) VALUES('Dois admins', $1) RETURNING id",
        [`dois-admins-${tag}@teste.invalid`]
      )).rows[0].id;
      empresasDaFixture.push(id);
      const admin = async (letra) => (await mockPool.query(
        "INSERT INTO usuarios(empresa_id, nome, email, senha_hash, papel) VALUES($1, $2, $3, 'hash', 'administrador') RETURNING id",
        [id, `Admin ${letra}`, `admin-${letra}-${tag}@teste.invalid`]
      )).rows[0].id;
      return { id, a: await admin('a'), b: await admin('b') };
    };

    const reqDe = (empresa, atorId, extra) => ({
      empresaId: empresa,
      usuario: { id: atorId, papel: 'administrador', email: `ator-${atorId}@pg.invalid`, empresa_id: empresa },
      auditContext: {},
      ...extra
    });

    // Segura as linhas dos admins numa transação do próprio teste, dispara as duas operações e só solta
    // depois que as duas estão paradas esperando lock: as duas leem o estado "2 admins" ao mesmo tempo.
    const emCorrida = async (empresa, operacoes) => {
      const trava = await mockPool.connect();
      try {
        await trava.query('BEGIN');
        await trava.query('SELECT id FROM usuarios WHERE empresa_id = $1 FOR UPDATE', [empresa]);
        const pendentes = operacoes.map((op) => op());
        for (let i = 0; i < 100; i += 1) {
          const { n } = (await mockPool.query(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
          )).rows[0];
          if (n >= 2) break;
          await new Promise((r) => setTimeout(r, 20));
        }
        await trava.query('COMMIT');
        return await Promise.all(pendentes);
      } finally {
        trava.release();
      }
    };

    const adminsAtivos = async (empresa) => (await mockPool.query(
      "SELECT count(*)::int AS n FROM usuarios WHERE empresa_id = $1 AND ativo = TRUE AND papel = 'administrador'", [empresa]
    )).rows[0].n;

    it('dois admins rebaixando um ao outro ao mesmo tempo: só um passa e a empresa mantém um admin', async () => {
      const e = await criarEmpresaComDoisAdmins();

      const resultados = await emCorrida(e.id, [
        () => chamar(usuariosController.editar, reqDe(e.id, e.a, { params: { id: e.b }, body: { papel: 'funcionario' } })),
        () => chamar(usuariosController.editar, reqDe(e.id, e.b, { params: { id: e.a }, body: { papel: 'funcionario' } }))
      ]);

      expect(resultados.filter((r) => r.status === 200)).toHaveLength(1);
      expect(resultados.filter((r) => r.erro?.code === 'ULTIMO_ADMIN_PROIBIDO')).toHaveLength(1);
      expect(await adminsAtivos(e.id)).toBe(1);
    });

    it('rebaixar um e desativar o outro ao mesmo tempo também deixa um admin ativo', async () => {
      const e = await criarEmpresaComDoisAdmins();

      const resultados = await emCorrida(e.id, [
        () => chamar(usuariosController.editar, reqDe(e.id, e.a, { params: { id: e.b }, body: { papel: 'funcionario' } })),
        () => chamar(usuariosController.alternarStatus, reqDe(e.id, e.b, { params: { id: e.a }, body: { ativo: false } }))
      ]);

      expect(resultados.filter((r) => r.erro?.code === 'ULTIMO_ADMIN_PROIBIDO')).toHaveLength(1);
      expect(await adminsAtivos(e.id)).toBe(1);
    });
  });
});

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const request = require('supertest');

// Resultado da contagem ao finalizar (diferenca, situacao, tem_diferenca) contra Postgres real.
// Só roda com TEST_DATABASE_URL apontando para um banco descartável cujo nome termina em _test ou _qa.
let mockPool;
jest.mock('../src/config/db', () => ({
  query: (...args) => mockPool.query(...args),
  getClient: () => mockPool.connect(),
  pool: { connect: () => mockPool.connect() }
}));

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

integration('Resultado da contagem (sobra, falta, sem diferença) — PostgreSQL real', () => {
  let app;
  let empresaId;
  let adminToken;
  let funcionarioToken;
  const usuarioIds = {};
  const empresasDaFixture = [];

  // Cada item: { estoque, contado } (contado null = não contado). Um produtor por contagem.
  const criarContagem = async (itens) => {
    const sufixo = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const contagemId = (await mockPool.query('INSERT INTO contagens(empresa_id) VALUES($1) RETURNING id', [empresaId])).rows[0].id;
    const fornecedorId = (await mockPool.query(
      "INSERT INTO contagem_fornecedores(contagem_id,fornecedor) VALUES($1,'Queijaria') RETURNING id",
      [contagemId]
    )).rows[0].id;
    const ids = [];
    for (const [i, { estoque, contado }] of itens.entries()) {
      const produtoId = (await mockPool.query(
        "INSERT INTO produtos(empresa_id,codigo,nome,fornecedor,estoque_atual) VALUES($1,$2,$3,'Queijaria',$4) RETURNING id",
        [empresaId, `RES-${sufixo}-${i}`, `Produto ${i}`, estoque]
      )).rows[0].id;
      ids.push((await mockPool.query(
        `INSERT INTO contagem_itens(contagem_fornecedor_id,produto_id,codigo,nome,estoque_referencia,quantidade_contada,contado_em)
         VALUES($1,$2,$3,$4,$5,$6, CASE WHEN $6::integer IS NULL THEN NULL ELSE NOW() END) RETURNING id`,
        [fornecedorId, produtoId, `RES-${sufixo}-${i}`, `Produto ${i}`, estoque, contado]
      )).rows[0].id);
    }
    return { contagemId, fornecedorId, itemIds: ids };
  };

  const finalizar = (contagemId, token = adminToken) =>
    request(app).put(`/api/contagens/${contagemId}/finalizar`).set('Authorization', `Bearer ${token}`);

  const itemDe = async (id) =>
    (await mockPool.query('SELECT diferenca, situacao, quantidade_contada FROM contagem_itens WHERE id = $1', [id])).rows[0];

  beforeAll(async () => {
    const url = new URL(process.env.TEST_DATABASE_URL);
    if (!/_(test|qa)$/.test(url.pathname)) throw new Error('Banco de integração deve terminar em _test ou _qa');
    mockPool = new Pool({ connectionString: url.href, max: 5 });
    await mockPool.query(fs.readFileSync(path.join(__dirname, '../sql/schema.sql'), 'utf8'));
    await require('../src/scripts/migrate').runMigrations();
    app = require('../src/app');

    empresaId = (await mockPool.query(
      "INSERT INTO empresas(nome,email_contato) VALUES('Resultado teste',$1) RETURNING id",
      [`resultado-${Date.now()}@teste.invalid`]
    )).rows[0].id;
    empresasDaFixture.push(empresaId);
    const hash = await require('bcryptjs').hash('TesteSegura123', 4);
    const { gerarAccessToken } = require('../src/config/jwt');
    for (const papel of ['administrador', 'funcionario']) {
      const usuarioId = (await mockPool.query(
        'INSERT INTO usuarios(empresa_id,nome,email,senha_hash,papel) VALUES($1,$2,$3,$4,$2) RETURNING id',
        [empresaId, papel, `${papel}-${Date.now()}@resultado.invalid`, hash]
      )).rows[0].id;
      usuarioIds[papel] = usuarioId;
      const token = gerarAccessToken({ id: usuarioId, empresa_id: empresaId, versao_sessao: 1 });
      if (papel === 'administrador') adminToken = token; else funcionarioToken = token;
    }
  }, 30000);

  afterAll(async () => {
    if (!mockPool) return;
    try {
      await mockPool.query('DELETE FROM audit_logs WHERE empresa_id = ANY($1::uuid[]) OR empresa_afetada_id = ANY($1::uuid[])', [empresasDaFixture]);
      await mockPool.query('DELETE FROM contagens WHERE empresa_id = ANY($1::uuid[])', [empresasDaFixture]);
      await mockPool.query('DELETE FROM empresas WHERE id = ANY($1::uuid[])', [empresasDaFixture]);
    } finally {
      await mockPool.end();
    }
  });

  it('contado 20 contra esperado 17 é "sobra" de +3 e marca a contagem com diferença', async () => {
    const { contagemId, fornecedorId, itemIds } = await criarContagem([{ estoque: 17, contado: 20 }]);

    const r = await finalizar(contagemId);

    expect(r.status).toBe(200);
    expect(await itemDe(itemIds[0])).toEqual({ diferenca: 3, situacao: 'sobra', quantidade_contada: 20 });
    expect((await mockPool.query('SELECT tem_diferenca, status FROM contagens WHERE id = $1', [contagemId])).rows[0])
      .toEqual({ tem_diferenca: true, status: 'finalizada' });
    expect((await mockPool.query('SELECT tem_diferenca FROM contagem_fornecedores WHERE id = $1', [fornecedorId])).rows[0].tem_diferenca).toBe(true);
  });

  it('contado abaixo do esperado é "falta" negativa; igual é "sem_diferenca"; zero conta como falta', async () => {
    const { contagemId, itemIds } = await criarContagem([
      { estoque: 17, contado: 15 },
      { estoque: 17, contado: 17 },
      { estoque: 6, contado: 0 }
    ]);

    expect((await finalizar(contagemId)).status).toBe(200);

    expect(await itemDe(itemIds[0])).toEqual({ diferenca: -2, situacao: 'falta', quantidade_contada: 15 });
    expect(await itemDe(itemIds[1])).toEqual({ diferenca: 0, situacao: 'sem_diferenca', quantidade_contada: 17 });
    expect(await itemDe(itemIds[2])).toEqual({ diferenca: -6, situacao: 'falta', quantidade_contada: 0 });
  });

  it('contagem só com itens iguais ao esperado fica sem diferença no fornecedor e na contagem', async () => {
    const { contagemId, fornecedorId, itemIds } = await criarContagem([{ estoque: 8, contado: 8 }]);

    expect((await finalizar(contagemId)).status).toBe(200);

    expect(await itemDe(itemIds[0])).toEqual({ diferenca: 0, situacao: 'sem_diferenca', quantidade_contada: 8 });
    expect((await mockPool.query('SELECT tem_diferenca FROM contagens WHERE id = $1', [contagemId])).rows[0].tem_diferenca).toBe(false);
    expect((await mockPool.query('SELECT tem_diferenca FROM contagem_fornecedores WHERE id = $1', [fornecedorId])).rows[0].tem_diferenca).toBe(false);
  });

  it('item não contado (NULL) continua sem diferença nem situação', async () => {
    const { contagemId, itemIds } = await criarContagem([
      { estoque: 5, contado: 9 },
      { estoque: 5, contado: null }
    ]);

    expect((await finalizar(contagemId)).status).toBe(200);

    expect(await itemDe(itemIds[0])).toMatchObject({ diferenca: 4, situacao: 'sobra' });
    expect(await itemDe(itemIds[1])).toEqual({ diferenca: null, situacao: null, quantidade_contada: null });
  });

  it('finalizar sem nenhum item contado devolve 400 SEM_ITENS_CONTADOS e a contagem continua aberta', async () => {
    const { contagemId } = await criarContagem([{ estoque: 5, contado: null }]);

    const r = await finalizar(contagemId);

    expect(r.status).toBe(400);
    expect(r.body.code).toBe('SEM_ITENS_CONTADOS');
    expect((await mockPool.query('SELECT status FROM contagens WHERE id = $1', [contagemId])).rows[0].status).toBe('em_andamento');
  });

  it('depois de finalizada, o funcionário vê situação e diferença; o administrador também', async () => {
    const { contagemId } = await criarContagem([{ estoque: 17, contado: 20 }]);
    expect((await finalizar(contagemId, funcionarioToken)).status).toBe(200);

    for (const token of [funcionarioToken, adminToken]) {
      const r = await request(app).get(`/api/contagens/${contagemId}`).set('Authorization', `Bearer ${token}`);
      expect(r.status).toBe(200);
      const texto = JSON.stringify(r.body);
      expect(texto).toContain('"sobra"');
      expect(texto).toContain('"estoque_referencia":17');
    }
  });

  it('grava quem digitou cada quantidade (só quando ela muda) e quem finalizou', async () => {
    const { contagemId, itemIds } = await criarContagem([{ estoque: 5, contado: null }, { estoque: 5, contado: null }]);
    const produtoIds = (await mockPool.query(
      'SELECT produto_id FROM contagem_itens WHERE id = ANY($1::uuid[]) ORDER BY codigo', [itemIds]
    )).rows.map((r) => r.produto_id);
    const salvar = (token, qtds) => request(app)
      .put(`/api/contagens/${contagemId}/salvar-progresso`)
      .set('Authorization', `Bearer ${token}`)
      .send({ fornecedor: 'Queijaria', itens: produtoIds.map((id, i) => ({ produto_id: id, quantidade_contada: qtds[i] })) });

    expect((await salvar(funcionarioToken, [3, 4])).status).toBe(200);
    // O administrador reenvia o 3 sem mudar e troca o 4 por 6: só o segundo item passa a ser dele.
    expect((await salvar(adminToken, [3, 6])).status).toBe(200);
    expect((await finalizar(contagemId, funcionarioToken)).status).toBe(200);

    const autores = (await mockPool.query(
      'SELECT id, contado_por FROM contagem_itens WHERE id = ANY($1::uuid[])', [itemIds]
    )).rows;
    expect(autores.find((r) => r.id === itemIds[0]).contado_por).toBe(usuarioIds.funcionario);
    expect(autores.find((r) => r.id === itemIds[1]).contado_por).toBe(usuarioIds.administrador);
    expect((await mockPool.query('SELECT finalizado_por FROM contagens WHERE id = $1', [contagemId])).rows[0].finalizado_por)
      .toBe(usuarioIds.funcionario);
  });

  it('finalizar duas vezes: a segunda recusa e o resultado não muda', async () => {
    const { contagemId, itemIds } = await criarContagem([{ estoque: 17, contado: 20 }]);
    expect((await finalizar(contagemId)).status).toBe(200);

    const segunda = await finalizar(contagemId);

    expect(segunda.status).toBe(404);
    expect(await itemDe(itemIds[0])).toMatchObject({ diferenca: 3, situacao: 'sobra' });
  });
});

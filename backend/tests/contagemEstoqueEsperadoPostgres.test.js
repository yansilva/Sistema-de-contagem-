const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const request = require('supertest');

// Estoque esperado (estoque_referencia) do item da contagem contra Postgres real.
// Regra: ao mudar a quantidade, a referência passa a ser o estoque_atual do produto naquele instante;
// repetir a mesma quantidade mantém a referência anterior; limpar a quantidade (null) idem.
// Só roda com TEST_DATABASE_URL apontando para um banco descartável cujo nome termina em _test ou _qa.
let mockPool;
jest.mock('../src/config/db', () => ({
  query: (...args) => mockPool.query(...args),
  getClient: () => mockPool.connect(),
  pool: { connect: () => mockPool.connect() }
}));

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

integration('Estoque esperado do item — PostgreSQL real', () => {
  let app;
  let empresaId;
  let funcionarioToken;
  const empresasDaFixture = [];

  const criarContagem = async ({ estoqueNoInicio, tipo = 'geral' }) => {
    const sufixo = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const produtoId = (await mockPool.query(
      "INSERT INTO produtos(empresa_id,codigo,nome,fornecedor,estoque_atual,contagem_em_pecas) VALUES($1,$2,'Queijo','Queijaria',$3,$4) RETURNING id",
      [empresaId, `ESP-${sufixo}`, estoqueNoInicio, tipo === 'pecas_queijo']
    )).rows[0].id;
    const contagemId = (await mockPool.query(
      'INSERT INTO contagens(empresa_id,tipo) VALUES($1,$2) RETURNING id',
      [empresaId, tipo]
    )).rows[0].id;
    const fornecedorId = (await mockPool.query(
      "INSERT INTO contagem_fornecedores(contagem_id,fornecedor) VALUES($1,'Queijaria') RETURNING id",
      [contagemId]
    )).rows[0].id;
    await mockPool.query(
      'INSERT INTO contagem_itens(contagem_fornecedor_id,produto_id,codigo,nome,estoque_referencia) VALUES($1,$2,$3,$4,$5)',
      [fornecedorId, produtoId, `ESP-${sufixo}`, 'Queijo', tipo === 'pecas_queijo' ? null : estoqueNoInicio]
    );
    return { contagemId, produtoId };
  };

  const salvar = (contagemId, produtoId, quantidade) =>
    request(app)
      .put(`/api/contagens/${contagemId}/salvar-progresso`)
      .set('Authorization', `Bearer ${funcionarioToken}`)
      .send({ fornecedor: 'Queijaria', itens: [{ produto_id: produtoId, quantidade_contada: quantidade }] });

  const referenciaDe = async (contagemId, produtoId) =>
    (await mockPool.query(
      `SELECT ci.estoque_referencia, ci.quantidade_contada
       FROM contagem_itens ci JOIN contagem_fornecedores cf ON cf.id = ci.contagem_fornecedor_id
       WHERE cf.contagem_id = $1 AND ci.produto_id = $2`,
      [contagemId, produtoId]
    )).rows[0];

  const definirEstoque = (produtoId, estoque) =>
    mockPool.query('UPDATE produtos SET estoque_atual = $2 WHERE id = $1', [produtoId, estoque]);

  beforeAll(async () => {
    const url = new URL(process.env.TEST_DATABASE_URL);
    if (!/_(test|qa)$/.test(url.pathname)) throw new Error('Banco de integração deve terminar em _test ou _qa');
    mockPool = new Pool({ connectionString: url.href, max: 5 });
    await mockPool.query(fs.readFileSync(path.join(__dirname, '../sql/schema.sql'), 'utf8'));
    await require('../src/scripts/migrate').runMigrations();
    app = require('../src/app');

    empresaId = (await mockPool.query(
      "INSERT INTO empresas(nome,email_contato) VALUES('Esperado teste',$1) RETURNING id",
      [`esperado-${Date.now()}@teste.invalid`]
    )).rows[0].id;
    empresasDaFixture.push(empresaId);
    const hash = await require('bcryptjs').hash('TesteSegura123', 4);
    const usuarioId = (await mockPool.query(
      "INSERT INTO usuarios(empresa_id,nome,email,senha_hash,papel) VALUES($1,'Func',$2,$3,'funcionario') RETURNING id",
      [empresaId, `func-${Date.now()}@esperado.invalid`, hash]
    )).rows[0].id;
    const { gerarAccessToken } = require('../src/config/jwt');
    funcionarioToken = gerarAccessToken({ id: usuarioId, empresa_id: empresaId, versao_sessao: 1 });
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

  it('ao contar, a referência vira o estoque atual do produto naquele instante, não o do início', async () => {
    const { contagemId, produtoId } = await criarContagem({ estoqueNoInicio: 10 });
    await definirEstoque(produtoId, 17); // importação de estoque depois do início da contagem

    expect((await salvar(contagemId, produtoId, 20)).status).toBe(200);

    expect(await referenciaDe(contagemId, produtoId)).toEqual({ estoque_referencia: 17, quantidade_contada: 20 });
  });

  it('repetir a mesma quantidade mantém a referência gravada, mesmo com o estoque do produto mudado', async () => {
    const { contagemId, produtoId } = await criarContagem({ estoqueNoInicio: 10 });
    await definirEstoque(produtoId, 17);
    expect((await salvar(contagemId, produtoId, 20)).status).toBe(200);
    await definirEstoque(produtoId, 25);

    expect((await salvar(contagemId, produtoId, 20)).status).toBe(200);

    expect((await referenciaDe(contagemId, produtoId)).estoque_referencia).toBe(17);
  });

  it('mudar a quantidade pega de novo o estoque atual do instante', async () => {
    const { contagemId, produtoId } = await criarContagem({ estoqueNoInicio: 10 });
    await definirEstoque(produtoId, 17);
    expect((await salvar(contagemId, produtoId, 20)).status).toBe(200);
    await definirEstoque(produtoId, 25);

    expect((await salvar(contagemId, produtoId, 21)).status).toBe(200);

    expect(await referenciaDe(contagemId, produtoId)).toEqual({ estoque_referencia: 25, quantidade_contada: 21 });
  });

  it('contar zero grava a referência do estoque atual (zero é contagem, não "não contado")', async () => {
    const { contagemId, produtoId } = await criarContagem({ estoqueNoInicio: 10 });
    await definirEstoque(produtoId, 4);

    expect((await salvar(contagemId, produtoId, 0)).status).toBe(200);

    expect(await referenciaDe(contagemId, produtoId)).toEqual({ estoque_referencia: 4, quantidade_contada: 0 });
  });

  it('contagem de peças não usa referência: segue NULL depois de salvar', async () => {
    const { contagemId, produtoId } = await criarContagem({ estoqueNoInicio: 9, tipo: 'pecas_queijo' });

    expect((await salvar(contagemId, produtoId, 3)).status).toBe(200);

    expect(await referenciaDe(contagemId, produtoId)).toEqual({ estoque_referencia: null, quantidade_contada: 3 });
  });

  it('o funcionário não recebe o estoque esperado durante a contagem em andamento', async () => {
    const { contagemId, produtoId } = await criarContagem({ estoqueNoInicio: 10 });
    expect((await salvar(contagemId, produtoId, 20)).status).toBe(200);

    const r = await request(app).get(`/api/contagens/${contagemId}`).set('Authorization', `Bearer ${funcionarioToken}`);

    expect(r.status).toBe(200);
    const texto = JSON.stringify(r.body);
    expect(texto).not.toContain('estoque_referencia');
    expect(texto).not.toContain('"diferenca"');
  });
});

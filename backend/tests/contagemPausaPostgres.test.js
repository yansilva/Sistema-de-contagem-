const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const request = require('supertest');

// Trava de pausa da contagem (PAUSA_MAXIMA_MIN = 30) contra Postgres real.
// Só roda com TEST_DATABASE_URL apontando para um banco descartável cujo nome termina em _test ou _qa.
let mockPool;
jest.mock('../src/config/db', () => ({
  query: (...args) => mockPool.query(...args),
  getClient: () => mockPool.connect(),
  pool: { connect: () => mockPool.connect() }
}));

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

integration('Trava de pausa de 30 minutos — PostgreSQL real', () => {
  let app;
  let empresaId;
  let funcionarioToken;
  const empresasDaFixture = [];

  // Cria uma contagem aberta com um produtor e dois produtos. A última atividade é `iniciado_em`
  // (nenhum item tem contado_em), então recuar `iniciado_em` simula a pausa.
  const criarContagem = async (minutosParada) => {
    const sufixo = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const produtos = [];
    for (const [i, estoque] of [10, 20].entries()) {
      produtos.push((await mockPool.query(
        "INSERT INTO produtos(empresa_id,codigo,nome,fornecedor,estoque_atual) VALUES($1,$2,$3,'Queijaria',$4) RETURNING id",
        [empresaId, `PAUSA-${sufixo}-${i}`, `Produto ${i}`, estoque]
      )).rows[0].id);
    }
    const contagemId = (await mockPool.query(
      "INSERT INTO contagens(empresa_id, iniciado_em) VALUES($1, NOW() - ($2 || ' minutes')::interval) RETURNING id",
      [empresaId, String(minutosParada)]
    )).rows[0].id;
    const fornecedorId = (await mockPool.query(
      "INSERT INTO contagem_fornecedores(contagem_id,fornecedor) VALUES($1,'Queijaria') RETURNING id",
      [contagemId]
    )).rows[0].id;
    for (const [i, produtoId] of produtos.entries()) {
      await mockPool.query(
        'INSERT INTO contagem_itens(contagem_fornecedor_id,produto_id,codigo,nome,estoque_referencia) VALUES($1,$2,$3,$4,$5)',
        [fornecedorId, produtoId, `PAUSA-${sufixo}-${i}`, `Produto ${i}`, [10, 20][i]]
      );
    }
    return { contagemId, produtos };
  };

  const salvar = (contagemId, itens) =>
    request(app)
      .put(`/api/contagens/${contagemId}/salvar-progresso`)
      .set('Authorization', `Bearer ${funcionarioToken}`)
      .send({ fornecedor: 'Queijaria', itens });

  const itensDe = async (contagemId) =>
    (await mockPool.query(
      `SELECT ci.produto_id, ci.quantidade_contada, ci.contado_em
       FROM contagem_itens ci JOIN contagem_fornecedores cf ON cf.id = ci.contagem_fornecedor_id
       WHERE cf.contagem_id = $1`,
      [contagemId]
    )).rows;

  beforeAll(async () => {
    const url = new URL(process.env.TEST_DATABASE_URL);
    if (!/_(test|qa)$/.test(url.pathname)) throw new Error('Banco de integração deve terminar em _test ou _qa');
    mockPool = new Pool({ connectionString: url.href, max: 5 });
    await mockPool.query(fs.readFileSync(path.join(__dirname, '../sql/schema.sql'), 'utf8'));
    await require('../src/scripts/migrate').runMigrations();
    app = require('../src/app');

    empresaId = (await mockPool.query(
      "INSERT INTO empresas(nome,email_contato) VALUES('Pausa teste',$1) RETURNING id",
      [`pausa-${Date.now()}@teste.invalid`]
    )).rows[0].id;
    empresasDaFixture.push(empresaId);
    const hash = await require('bcryptjs').hash('TesteSegura123', 4);
    const usuarioId = (await mockPool.query(
      "INSERT INTO usuarios(empresa_id,nome,email,senha_hash,papel) VALUES($1,'Func',$2,$3,'funcionario') RETURNING id",
      [empresaId, `func-${Date.now()}@pausa.invalid`, hash]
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

  it('parada há 29 minutos ainda salva a quantidade', async () => {
    const { contagemId, produtos } = await criarContagem(29);

    const r = await salvar(contagemId, [{ produto_id: produtos[0], quantidade_contada: 7 }]);

    expect(r.status).toBe(200);
    const item = (await itensDe(contagemId)).find((i) => i.produto_id === produtos[0]);
    expect(item.quantidade_contada).toBe(7);
  });

  it('parada há 31 minutos recusa com 409 ESTOQUE_DESATUALIZADO e não grava nada', async () => {
    const { contagemId, produtos } = await criarContagem(31);

    const r = await salvar(contagemId, [{ produto_id: produtos[0], quantidade_contada: 7 }]);

    expect(r.status).toBe(409);
    expect(r.body.code).toBe('ESTOQUE_DESATUALIZADO');
    const itens = await itensDe(contagemId);
    expect(itens.every((i) => i.quantidade_contada === null && i.contado_em === null)).toBe(true);
  });

  it('importação de estoque depois da última atividade libera a contagem parada há 31 minutos', async () => {
    const { contagemId, produtos } = await criarContagem(31);
    await mockPool.query(
      "INSERT INTO historico_importacao_estoque(empresa_id, nome_arquivo) VALUES($1, 'estoque.pdf')",
      [empresaId]
    );

    const r = await salvar(contagemId, [{ produto_id: produtos[0], quantidade_contada: 7 }]);

    expect(r.status).toBe(200);
  });

  it('salvar renova a última atividade: contagem iniciada há horas continua salvando se houve save recente', async () => {
    const { contagemId, produtos } = await criarContagem(29);
    expect((await salvar(contagemId, [{ produto_id: produtos[0], quantidade_contada: 3 }])).status).toBe(200);
    // A última atividade passa a ser o contado_em do item; o início antigo não pode mais travar.
    await mockPool.query("UPDATE contagens SET iniciado_em = NOW() - interval '120 minutes' WHERE id = $1", [contagemId]);

    const r = await salvar(contagemId, [{ produto_id: produtos[1], quantidade_contada: 4 }]);

    expect(r.status).toBe(200);
  });

  // Achado 5 (em andamento no backend): limpar a quantidade também grava contado_em = NOW(),
  // para que apagar um valor conte como atividade e não deixe a pausa correr sem aviso.
  it('limpar a quantidade (null) também grava contado_em e renova a atividade', async () => {
    const { contagemId, produtos } = await criarContagem(29);
    expect((await salvar(contagemId, [{ produto_id: produtos[0], quantidade_contada: 5 }])).status).toBe(200);
    await mockPool.query(
      `UPDATE contagem_itens ci SET contado_em = NOW() - interval '29 minutes'
       FROM contagem_fornecedores cf WHERE cf.id = ci.contagem_fornecedor_id AND cf.contagem_id = $1`,
      [contagemId]
    );

    const limpar = await salvar(contagemId, [{ produto_id: produtos[0], quantidade_contada: null }]);

    expect(limpar.status).toBe(200);
    const item = (await itensDe(contagemId)).find((i) => i.produto_id === produtos[0]);
    expect(item.quantidade_contada).toBeNull();
    expect(item.contado_em).not.toBeNull();
    expect(Date.now() - new Date(item.contado_em).getTime()).toBeLessThan(60 * 1000);
  });
});

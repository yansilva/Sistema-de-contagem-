const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

// Valida o SQL da importação de catálogo contra um Postgres real: estoque não informado preserva o saldo.
// Só roda com TEST_DATABASE_URL apontando para um banco de TESTE (nome com "test" ou "teste").
let mockPool;
jest.mock('../src/config/db', () => ({
  query: (...args) => mockPool.query(...args),
  getClient: () => mockPool.connect(),
  pool: { connect: () => mockPool.connect() }
}));

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

integration('Importar catálogo preserva estoque (Postgres real)', () => {
  const empresasDaFixture = [];
  let produtosController;
  let empresaId;
  let gestorId;

  const importar = (body) =>
    new Promise((resolve) => {
      const req = {
        empresaId,
        body,
        usuario: { id: gestorId, papel: 'gestor', email: 'gestor@pg.invalid' },
        auditContext: {}
      };
      const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(corpo) { resolve({ status: this.statusCode, body: corpo }); return this; }
      };
      produtosController.importar(req, res, (erro) => resolve({ erro }));
    });

  const criar = async (codigo, estoque) =>
    (await mockPool.query(
      'INSERT INTO produtos(empresa_id, codigo, nome, fornecedor, estoque_atual) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [empresaId, codigo, 'Antigo', 'Queijaria', estoque]
    )).rows[0].id;

  const estoque = async (codigo) =>
    (await mockPool.query('SELECT estoque_atual FROM produtos WHERE empresa_id = $1 AND codigo = $2', [empresaId, codigo])).rows[0].estoque_atual;

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (!/test|teste/i.test(new URL(url).pathname)) {
      throw new Error('TEST_DATABASE_URL precisa apontar para um banco de teste (nome com "test" ou "teste").');
    }
    mockPool = new Pool({ connectionString: url, max: 5 });
    await mockPool.query(fs.readFileSync(path.join(__dirname, '../sql/schema.sql'), 'utf8'));
    empresaId = (await mockPool.query(
      "INSERT INTO empresas(nome, email_contato) VALUES('Importar teste', $1) RETURNING id",
      [`importar-${Date.now()}@teste.invalid`]
    )).rows[0].id;
    empresasDaFixture.push(empresaId);
    gestorId = (await mockPool.query(
      "INSERT INTO usuarios(empresa_id, nome, email, senha_hash, papel) VALUES($1, 'Gestor', $2, 'x', 'gestor') RETURNING id",
      [empresaId, `gestor-imp-${Date.now()}@teste.invalid`]
    )).rows[0].id;
    produtosController = require('../src/controllers/produtosController');
  });

  afterAll(async () => {
    if (!mockPool) return;
    try {
      await mockPool.query('DELETE FROM audit_logs WHERE empresa_id = ANY($1::uuid[]) OR empresa_afetada_id = ANY($1::uuid[])', [empresasDaFixture]);
      await mockPool.query('DELETE FROM empresas WHERE id = ANY($1::uuid[])', [empresasDaFixture]);
    } finally {
      await mockPool.end();
    }
  });

  it.each(['mesclar', 'substituir'])('modo %s: produto existente sem estoque_atual mantém o saldo', async (modo) => {
    const codigo = `IMP-KEEP-${modo}-${Date.now()}`;
    await criar(codigo, 12);
    const r = await importar({ modo, produtos: [{ codigo, nome: 'Novo nome', fornecedor: 'Queijaria' }] });
    expect(r.erro).toBeUndefined();
    expect(await estoque(codigo)).toBe(12);
  });

  it('produto existente com estoque_atual informado passa a ter o valor novo (inclusive 0)', async () => {
    const codigo = `IMP-SET-${Date.now()}`;
    await criar(codigo, 12);
    await importar({ modo: 'mesclar', produtos: [{ codigo, nome: 'N', fornecedor: 'Queijaria', estoque_atual: 5 }] });
    expect(await estoque(codigo)).toBe(5);
    await importar({ modo: 'mesclar', produtos: [{ codigo, nome: 'N', fornecedor: 'Queijaria', estoque_atual: 0 }] });
    expect(await estoque(codigo)).toBe(0);
  });

  it('código repetido no mesmo arquivo: vale o nome da última linha e o último estoque informado', async () => {
    const codigo = `IMP-DUP-${Date.now()}`;
    await criar(codigo, 12);
    const r = await importar({
      modo: 'mesclar',
      produtos: [
        { codigo, nome: 'Primeiro', fornecedor: 'Queijaria', estoque_atual: 7 },
        { codigo: ` ${codigo} `, nome: 'Último', fornecedor: 'Laticínio' }
      ]
    });
    expect(r.erro).toBeUndefined();
    const linha = (await mockPool.query(
      'SELECT nome, fornecedor, estoque_atual FROM produtos WHERE empresa_id = $1 AND codigo = $2', [empresaId, codigo]
    )).rows;
    expect(linha).toEqual([{ nome: 'Último', fornecedor: 'Laticínio', estoque_atual: 7 }]);
  });

  it('catálogo grande (700 produtos, metade sem estoque) entra inteiro em lote', async () => {
    const prefixo = `IMP-BIG-${Date.now()}`;
    const produtos = Array.from({ length: 700 }, (_, i) => ({
      codigo: `${prefixo}-${i}`, nome: `P ${i}`, fornecedor: 'Queijaria', ...(i % 2 ? { estoque_atual: i } : {})
    }));
    const r = await importar({ modo: 'mesclar', produtos });
    expect(r.erro).toBeUndefined();
    expect(r.body.data.totalProcessados).toBe(700);
    const { n, soma } = (await mockPool.query(
      'SELECT count(*)::int AS n, sum(estoque_atual)::int AS soma FROM produtos WHERE empresa_id = $1 AND codigo LIKE $2',
      [empresaId, `${prefixo}-%`]
    )).rows[0];
    expect(n).toBe(700);
    expect(soma).toBe(Array.from({ length: 700 }, (_, i) => (i % 2 ? i : 0)).reduce((a, b) => a + b, 0));
  });

  it('produto novo sem estoque_atual nasce com 0', async () => {
    const codigo = `IMP-NEW-${Date.now()}`;
    const r = await importar({ modo: 'mesclar', produtos: [{ codigo, nome: 'Novo', fornecedor: 'Queijaria' }] });
    expect(r.erro).toBeUndefined();
    expect(await estoque(codigo)).toBe(0);
  });
});

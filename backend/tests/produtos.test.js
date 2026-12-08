const request = require('supertest');
const db = require('../src/config/db');
const { gerarAccessToken } = require('../src/config/jwt');

const mockClientQuery = jest.fn();
const mockClient = {
  query: mockClientQuery,
  release: jest.fn()
};

jest.mock('../src/config/db', () => ({
  query: jest.fn(),
  getClient: jest.fn(),
  pool: { connect: jest.fn().mockRejectedValue(new Error('no local db')) }
}));

const app = require('../src/app');

describe('Validação de classificação', () => {
  const schemas = require('../src/validators/schemas');
  it('aceita booleano na criação e edição e interpreta filtro false', () => {
    expect(schemas.criarProdutoSchema.body.parse({codigo:'Q',nome:'Queijo',fornecedor:'F',contagem_em_pecas:true}).contagem_em_pecas).toBe(true);
    expect(schemas.editarProdutoSchema.body.parse({contagem_em_pecas:false}).contagem_em_pecas).toBe(false);
    expect(schemas.listarProdutosQuerySchema.query.parse({contagem_em_pecas:'false'}).contagem_em_pecas).toBe(false);
    expect(() => schemas.listarProdutosQuerySchema.query.parse({contagem_em_pecas:'yes'})).toThrow();
  });
});

describe('Importação de catálogo preserva estoque quando não informado', () => {
  const schemas = require('../src/validators/schemas');
  const empresaId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const gestorId = '11111111-1111-1111-1111-111111111111';
  let tokenGestor;

  beforeAll(() => {
    process.env.JWT_SECRET = 'segredo_de_teste_super_seguro_1234567890';
    tokenGestor = gerarAccessToken({ id: gestorId, empresa_id: empresaId });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    db.getClient.mockResolvedValue(mockClient);
  });

  it('o schema não inventa estoque_atual quando o item não o traz', () => {
    const base = { codigo: 'A', nome: 'A', fornecedor: 'F' };
    const sem = schemas.importarProdutosSchema.body.parse({ produtos: [base] }).produtos[0];
    expect(sem.estoque_atual).toBeUndefined();
    const zero = schemas.importarProdutosSchema.body.parse({ produtos: [{ ...base, estoque_atual: 0 }] }).produtos[0];
    expect(zero.estoque_atual).toBe(0);
  });

  it('POST /api/produtos/importar grava em dois lotes: com estoque (inclusive 0) e sem estoque (preserva o saldo)', async () => {
    db.query.mockResolvedValueOnce({
      rows: [{ id: gestorId, nome: 'Gestor', email: 'g@teste.com', papel: 'gestor', ativo: true, must_change_password: false, empresa_id: empresaId, empresa_nome: 'Empresa', plano: 'ativo' }]
    });
    mockClientQuery.mockResolvedValue({ rows: [] });

    const res = await request(app)
      .post('/api/produtos/importar')
      .set('Authorization', `Bearer ${tokenGestor}`)
      .send({
        modo: 'mesclar',
        produtos: [
          { codigo: 'SEM', nome: 'Sem estoque', fornecedor: 'F' },
          { codigo: 'COM', nome: 'Com estoque', fornecedor: 'F', estoque_atual: 5 },
          { codigo: 'ZERO', nome: 'Zerado', fornecedor: 'F', estoque_atual: 0 }
        ]
      });

    expect(res.statusCode).toBe(200);
    expect(res.body.data.totalProcessados).toBe(3);
    const inserts = mockClientQuery.mock.calls.filter(([sql]) => typeof sql === 'string' && sql.includes('INSERT INTO produtos'));
    expect(inserts).toHaveLength(2);
    const [comEstoque, semEstoque] = inserts;
    expect(comEstoque[1].slice(1)).toEqual([['COM', 'ZERO'], ['Com estoque', 'Zerado'], ['F', 'F'], [5, 0]]);
    expect(comEstoque[0]).toMatch(/estoque_atual = EXCLUDED\.estoque_atual/);
    expect(semEstoque[1].slice(1)).toEqual([['SEM'], ['Sem estoque'], ['F'], [null]]);
    expect(semEstoque[0]).not.toMatch(/estoque_atual = EXCLUDED/);
  });
});

describe('Produtos API (CRUD, Paginação e Permissões)', () => {
  const empresaId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const gestorId = '11111111-1111-1111-1111-111111111111';
  const funcId = '22222222-2222-2222-2222-222222222222';

  let tokenGestor;
  let tokenFuncionario;

  beforeAll(() => {
    process.env.JWT_SECRET = 'segredo_de_teste_super_seguro_1234567890';
    tokenGestor = gerarAccessToken({ id: gestorId, empresa_id: empresaId });
    tokenFuncionario = gerarAccessToken({ id: funcId, empresa_id: empresaId });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    db.getClient.mockResolvedValue(mockClient);
  });

  it('GET /api/produtos — deve listar produtos paginados com sucesso', async () => {
    // 1. Auth check
    db.query
      .mockResolvedValueOnce({
        rows: [
          {
            id: funcId,
            nome: 'Funcionário',
            email: 'func@teste.com',
            papel: 'funcionario',
            empresa_id: empresaId,
            empresa_nome: 'Empresa',
            plano: 'ativo'
          }
        ]
      })
      // 2. Count total
      .mockResolvedValueOnce({ rows: [{ total: 1 }] })
      // 3. Select produtos
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'prod-1',
            codigo: '001',
            nome: 'Camiseta',
            fornecedor: 'Têxtil',
            criado_em: new Date().toISOString()
          }
        ]
      });

    const res = await request(app)
      .get('/api/produtos?page=1&limit=10')
      .set('Authorization', `Bearer ${tokenFuncionario}`);

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.produtos).toHaveLength(1);
    expect(res.body.data.pagination).toEqual({
      page: 1,
      limit: 10,
      total: 1,
      totalPages: 1
    });
  });

  it('POST /api/produtos — gestor pode criar produto', async () => {
    db.query
      .mockResolvedValueOnce({
        rows: [
          {
            id: gestorId,
            nome: 'Gestor',
            email: 'gestor@teste.com',
            papel: 'gestor',
            ativo: true,
            must_change_password: false,
            empresa_id: empresaId,
            empresa_nome: 'Empresa',
            plano: 'ativo'
          }
        ]
      });

    mockClientQuery.mockImplementation(async (sql) => {
      if (typeof sql === 'string' && sql.includes('INSERT INTO produtos')) {
        return {
          rows: [
            {
              id: 'prod-new',
              codigo: 'SKU-99',
              nome: 'Novo Produto',
              fornecedor: 'Fornecedor A',
              estoque_atual: 0,
              criado_em: new Date().toISOString()
            }
          ]
        };
      }
      return { rows: [] };
    });

    const res = await request(app)
      .post('/api/produtos')
      .set('Authorization', `Bearer ${tokenGestor}`)
      .send({
        codigo: 'SKU-99',
        nome: 'Novo Produto',
        fornecedor: 'Fornecedor A'
      });

    expect(res.statusCode).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.produto.codigo).toBe('SKU-99');
  });

  it('POST /api/produtos — funcionário comum NÃO pode criar produto (403 Forbidden)', async () => {
    db.query.mockResolvedValueOnce({
      rows: [
        {
          id: funcId,
          nome: 'Funcionário',
          email: 'func@teste.com',
          papel: 'funcionario',
          empresa_id: empresaId,
          empresa_nome: 'Empresa',
          plano: 'ativo'
        }
      ]
    });

    const res = await request(app)
      .post('/api/produtos')
      .set('Authorization', `Bearer ${tokenFuncionario}`)
      .send({
        codigo: 'SKU-99',
        nome: 'Novo Produto',
        fornecedor: 'Fornecedor A'
      });

    expect(res.statusCode).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe('ACESSO_RESTRITO_GESTOR');
  });
});

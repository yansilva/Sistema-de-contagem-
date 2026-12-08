const request = require('supertest');
const bcrypt = require('bcryptjs');
const db = require('../src/config/db');
const { gerarAccessToken } = require('../src/config/jwt');

jest.mock('../src/config/db', () => ({
  query: jest.fn(),
  getClient: jest.fn(),
  pool: { connect: jest.fn().mockRejectedValue(new Error('no local db')) }
}));

const app = require('../src/app');

describe('Gestão de Usuários e Troca Obrigatória de Senha', () => {
  const empresaA = '11111111-1111-1111-1111-111111111111';
  const adminId = '22222222-2222-2222-2222-222222222222';
  const funcionarioId = '33333333-3333-3333-3333-333333333333';

  let adminToken;
  let funcionarioTokenComTrocaPendente;

  beforeAll(() => {
    process.env.JWT_SECRET = 'segredo_de_teste_super_seguro_1234567890';
    adminToken = gerarAccessToken({ id: adminId, empresa_id: empresaA });
    funcionarioTokenComTrocaPendente = gerarAccessToken({ id: funcionarioId, empresa_id: empresaA });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    db.getClient.mockImplementation(() => ({
      query: (sql, params) => {
        const command = String(sql).trim().toUpperCase();
        if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(command)) return Promise.resolve({ rows: [] });
        return db.query(sql, params);
      },
      release: jest.fn()
    }));
  });

  it('POST /api/usuarios — Administrador cadastra funcionário com senha temporária', async () => {
    // 1. auth middleware
    db.query
      .mockResolvedValueOnce({
        rows: [
          {
            id: adminId,
            nome: 'Admin',
            papel: 'administrador',
            ativo: true,
            must_change_password: false,
            empresa_id: empresaA,
            plano: 'ativo'
          }
        ]
      })
      // 2. verifica se email existe
      .mockResolvedValueOnce({ rows: [] })
      // 3. INSERT usuario
      .mockResolvedValueOnce({
        rows: [
          {
            id: funcionarioId,
            nome: 'Funcionario 1',
            email: 'func1@empresa.com',
            papel: 'funcionario',
            ativo: true,
            must_change_password: true,
            criado_em: new Date().toISOString()
          }
        ]
      });

    const res = await request(app)
      .post('/api/usuarios')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        nome: 'Funcionario 1',
        email: 'func1@empresa.com',
        papel: 'funcionario',
        senha_temporaria: 'TempPass@123'
      });

    expect(res.statusCode).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.usuario.must_change_password).toBe(true);
  });

  it('GET /api/produtos — Bloqueia funcionário se must_change_password estiver pendente', async () => {
    db.query.mockResolvedValueOnce({
      rows: [
        {
          id: funcionarioId,
          nome: 'Funcionario 1',
          papel: 'funcionario',
          ativo: true,
          must_change_password: true, // DEVE TROCAR SENHA!
          empresa_id: empresaA,
          plano: 'ativo'
        }
      ]
    });

    const res = await request(app)
      .get('/api/produtos')
      .set('Authorization', `Bearer ${funcionarioTokenComTrocaPendente}`);

    expect(res.statusCode).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe('TROCA_SENHA_OBRIGATORIA');
  });

  it('PUT /api/auth/senha — Funcionário com troca pendente consegue alterar senha e liberar acesso', async () => {
    const senhaAntigaHash = await bcrypt.hash('TempPass@123', 10);

    db.query
      // 1. auth middleware
      .mockResolvedValueOnce({
        rows: [
          {
            id: funcionarioId,
            nome: 'Funcionario 1',
            papel: 'funcionario',
            ativo: true,
            must_change_password: true,
            empresa_id: empresaA,
            plano: 'ativo'
          }
        ]
      })
      // 2. buscar usuario para verificar senha atual
      .mockResolvedValueOnce({
        rows: [{ senha_hash: senhaAntigaHash, must_change_password: true }]
      })
      // 3. update senha_hash e must_change_password = false
      .mockResolvedValueOnce({ rows: [] });

    const res = await request(app)
      .put('/api/auth/senha')
      .set('Authorization', `Bearer ${funcionarioTokenComTrocaPendente}`)
      .send({
        senhaAtual: 'TempPass@123',
        novaSenha: 'NovaSenhaDefinitiva@2026'
      });

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('PATCH /api/usuarios/:id/status — Impede administrador de desativar a si próprio', async () => {
    db.query.mockResolvedValueOnce({
      rows: [
        {
          id: adminId,
          nome: 'Admin',
          papel: 'administrador',
          ativo: true,
          must_change_password: false,
          empresa_id: empresaA,
          plano: 'ativo'
        }
      ]
    });

    const res = await request(app)
      .patch(`/api/usuarios/${adminId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ ativo: false });

    expect(res.statusCode).toBe(409);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe('AUTO_DESATIVACAO_PROIBIDA');
  });

  it('PATCH /api/usuarios/:id/status — Administrador desativa funcionário com sucesso', async () => {
    db.query
      // auth middleware
      .mockResolvedValueOnce({
        rows: [
          {
            id: adminId,
            nome: 'Admin',
            papel: 'administrador',
            ativo: true,
            must_change_password: false,
            empresa_id: empresaA,
            plano: 'ativo'
          }
        ]
      })
      // checagem de papel e ativo do usuário alvo
      .mockResolvedValueOnce({
        rows: [
          {
            papel: 'funcionario',
            ativo: true
          }
        ]
      })
      // update usuario ativo = false
      .mockResolvedValueOnce({
        rows: [
          {
            id: funcionarioId,
            nome: 'Funcionario 1',
            email: 'func1@empresa.com',
            papel: 'funcionario',
            ativo: false
          }
        ]
      })
      // revogar refresh tokens
      .mockResolvedValueOnce({ rows: [] });

    const res = await request(app)
      .patch(`/api/usuarios/${funcionarioId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ ativo: false });

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.usuario.ativo).toBe(false);
  });

  it('POST /api/usuarios/:id/reset-senha — invalida imediatamente a sessão anterior', async () => {
    db.query
      .mockResolvedValueOnce({
        rows: [{
          id: adminId,
          nome: 'Admin',
          email: 'admin@empresa.com',
          papel: 'administrador',
          ativo: true,
          must_change_password: false,
          empresa_id: empresaA,
          plano: 'ativo',
          versao_sessao: 1
        }]
      })
      .mockResolvedValueOnce({
        rows: [{
          id: funcionarioId,
          nome: 'Funcionario 1',
          email: 'func1@empresa.com',
          papel: 'funcionario',
          must_change_password: true
        }]
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'log-1', criado_em: new Date().toISOString() }] });

    const res = await request(app)
      .post(`/api/usuarios/${funcionarioId}/reset-senha`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ novaSenhaTemporaria: 'OutraSenhaTemporaria123' });

    expect(res.statusCode).toBe(200);
    expect(db.query.mock.calls.some(([sql]) => String(sql).includes('versao_sessao = versao_sessao + 1'))).toBe(true);
    expect(db.query.mock.calls.some(([sql]) => String(sql).includes('UPDATE refresh_tokens SET revogado = TRUE'))).toBe(true);
  });

  describe('GET /api/usuarios — parâmetros da lista', () => {
    const adminLogado = {
      rows: [{ id: adminId, nome: 'Admin', papel: 'administrador', ativo: true, must_change_password: false, empresa_id: empresaA, plano: 'ativo' }]
    };
    const listar = (qs) => request(app).get(`/api/usuarios${qs}`).set('Authorization', `Bearer ${adminToken}`);

    it.each([
      ['página que não é número', '?page=abc'],
      ['limite acima de 100', '?limit=500'],
      ['busca repetida (vira lista)', '?search=a&search=b']
    ])('%s dá 400 de validação, não 500, e não consulta a lista', async (_nome, qs) => {
      db.query.mockResolvedValueOnce(adminLogado);

      const res = await listar(qs);

      expect(res.statusCode).toBe(400);
      expect(db.query.mock.calls.some(([sql]) => String(sql).includes('ORDER BY criado_em DESC'))).toBe(false);
    });

    it('sem parâmetros usa página 1 e 50 por página; a busca vai sem espaços e em minúsculas', async () => {
      db.query
        .mockResolvedValueOnce(adminLogado)
        .mockResolvedValueOnce({ rows: [{ total: 0 }] })
        .mockResolvedValueOnce({ rows: [] });
      const semParametros = await listar('');
      expect(semParametros.statusCode).toBe(200);
      expect(semParametros.body.data.paginacao).toMatchObject({ pagina: 1, limite: 50 });

      db.query
        .mockResolvedValueOnce(adminLogado)
        .mockResolvedValueOnce({ rows: [{ total: 0 }] })
        .mockResolvedValueOnce({ rows: [] });
      expect((await listar('?search=%20Maria%20&page=2&limit=10')).statusCode).toBe(200);
      const [, params] = db.query.mock.calls.at(-1);
      expect(params).toEqual([empresaA, '%maria%', 10, 10]);
    });
  });
});

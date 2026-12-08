const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const request = require('supertest');

// Refresh token contra Postgres real: vencido é recusado e não consome nada; válido rotaciona.
// Só roda com TEST_DATABASE_URL apontando para um banco descartável cujo nome termina em _test ou _qa.
let mockPool;
jest.mock('../src/config/db', () => ({
  query: (...args) => mockPool.query(...args),
  getClient: () => mockPool.connect(),
  pool: { connect: () => mockPool.connect() }
}));

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

integration('Refresh token — PostgreSQL real', () => {
  let app;
  let gerarRefreshToken;
  let hashToken;
  let empresaId;
  let hashSenha;
  const empresasDaFixture = [];

  const criarUsuario = async ({ ativo = true } = {}) => {
    const sufixo = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return (await mockPool.query(
      "INSERT INTO usuarios(empresa_id,nome,email,senha_hash,papel,ativo) VALUES($1,'Func',$2,$3,'funcionario',$4) RETURNING id",
      [empresaId, `func-${sufixo}@refresh.invalid`, hashSenha, ativo]
    )).rows[0].id;
  };

  // `minutosParaExpirar` negativo = já vencido.
  const criarRefresh = async (usuarioId, { minutosParaExpirar = 60 * 24, revogado = false } = {}) => {
    const { token } = gerarRefreshToken();
    await mockPool.query(
      "INSERT INTO refresh_tokens(usuario_id,token_hash,expira_em,revogado) VALUES($1,$2,NOW() + ($3 || ' minutes')::interval,$4)",
      [usuarioId, hashToken(token), String(minutosParaExpirar), revogado]
    );
    return token;
  };

  const renovar = (refreshToken) => request(app).post('/api/auth/refresh').send({ refreshToken });

  const tokensDe = async (usuarioId) =>
    (await mockPool.query('SELECT token_hash, revogado FROM refresh_tokens WHERE usuario_id = $1', [usuarioId])).rows;

  beforeAll(async () => {
    const url = new URL(process.env.TEST_DATABASE_URL);
    if (!/_(test|qa)$/.test(url.pathname)) throw new Error('Banco de integração deve terminar em _test ou _qa');
    mockPool = new Pool({ connectionString: url.href, max: 5 });
    await mockPool.query(fs.readFileSync(path.join(__dirname, '../sql/schema.sql'), 'utf8'));
    await require('../src/scripts/migrate').runMigrations();
    app = require('../src/app');
    ({ gerarRefreshToken, hashToken } = require('../src/config/jwt'));

    empresaId = (await mockPool.query(
      "INSERT INTO empresas(nome,email_contato) VALUES('Refresh teste',$1) RETURNING id",
      [`refresh-${Date.now()}@teste.invalid`]
    )).rows[0].id;
    empresasDaFixture.push(empresaId);
    hashSenha = await require('bcryptjs').hash('TesteSegura123', 4);
  }, 30000);

  afterAll(async () => {
    if (!mockPool) return;
    try {
      await mockPool.query('DELETE FROM audit_logs WHERE empresa_id = ANY($1::uuid[]) OR empresa_afetada_id = ANY($1::uuid[])', [empresasDaFixture]);
      await mockPool.query('DELETE FROM empresas WHERE id = ANY($1::uuid[])', [empresasDaFixture]);
    } finally {
      await mockPool.end();
    }
  });

  it('refresh vencido é recusado com 401 TOKEN_EXPIRADO, sem emitir token novo e sem revogar o antigo', async () => {
    const usuarioId = await criarUsuario();
    const vencido = await criarRefresh(usuarioId, { minutosParaExpirar: -5 });

    const r = await renovar(vencido);

    expect(r.status).toBe(401);
    expect(r.body.code).toBe('TOKEN_EXPIRADO');
    expect(r.body.data?.accessToken).toBeUndefined();
    const tokens = await tokensDe(usuarioId);
    expect(tokens).toHaveLength(1); // nada novo foi emitido
    expect(tokens[0].revogado).toBe(false); // a recusa por expiração faz rollback, não consome nem revoga
  });

  it('um refresh vencido não derruba os outros tokens válidos do mesmo usuário', async () => {
    const usuarioId = await criarUsuario();
    const vencido = await criarRefresh(usuarioId, { minutosParaExpirar: -1 });
    await criarRefresh(usuarioId, { minutosParaExpirar: 60 });

    expect((await renovar(vencido)).status).toBe(401);

    const tokens = await tokensDe(usuarioId);
    expect(tokens).toHaveLength(2);
    expect(tokens.every((t) => t.revogado === false)).toBe(true);
  });

  it('refresh válido rotaciona: devolve par novo, revoga o antigo e o antigo não vale mais', async () => {
    const usuarioId = await criarUsuario();
    const valido = await criarRefresh(usuarioId, { minutosParaExpirar: 60 });

    const r = await renovar(valido);

    expect(r.status).toBe(200);
    expect(r.body.data.accessToken).toEqual(expect.any(String));
    expect(r.body.data.refreshToken).toEqual(expect.any(String));
    expect(r.body.data.refreshToken).not.toBe(valido);
    const antigo = (await mockPool.query('SELECT revogado FROM refresh_tokens WHERE token_hash = $1', [hashToken(valido)])).rows[0];
    expect(antigo.revogado).toBe(true);
    const novo = (await mockPool.query('SELECT revogado FROM refresh_tokens WHERE token_hash = $1', [hashToken(r.body.data.refreshToken)])).rows[0];
    expect(novo.revogado).toBe(false);
  });

  const versaoSessao = async (usuarioId) =>
    (await mockPool.query('SELECT versao_sessao FROM usuarios WHERE id = $1', [usuarioId])).rows[0].versao_sessao;

  it('resposta da troca perdida: reenviar o mesmo token logo depois renova sem derrubar a sessão', async () => {
    const usuarioId = await criarUsuario();
    const outroAparelho = await criarRefresh(usuarioId, { minutosParaExpirar: 60 });
    const valido = await criarRefresh(usuarioId, { minutosParaExpirar: 60 });
    const perdida = await renovar(valido); // o servidor trocou, mas o celular nunca recebeu
    expect(perdida.status).toBe(200);

    const reenvio = await renovar(valido);

    expect(reenvio.status).toBe(200);
    expect(reenvio.body.data.refreshToken).not.toBe(perdida.body.data.refreshToken);
    expect(await versaoSessao(usuarioId)).toBe(1); // nada foi invalidado
    // O substituto que nunca chegou é revogado; o novo e o do outro aparelho seguem valendo.
    const revogado = async (token) =>
      (await mockPool.query('SELECT revogado FROM refresh_tokens WHERE token_hash = $1', [hashToken(token)])).rows[0].revogado;
    expect(await revogado(perdida.body.data.refreshToken)).toBe(true);
    expect(await revogado(outroAparelho)).toBe(false);
    expect((await renovar(reenvio.body.data.refreshToken)).status).toBe(200);
  });

  it('o substituto que nunca chegou, se aparecer depois, é tratado como roubo', async () => {
    const usuarioId = await criarUsuario();
    const valido = await criarRefresh(usuarioId, { minutosParaExpirar: 60 });
    const perdida = await renovar(valido);
    expect((await renovar(valido)).status).toBe(200);

    const r = await renovar(perdida.body.data.refreshToken);

    expect(r.body.code).toBe('SESSAO_COMPROMETIDA');
    expect((await tokensDe(usuarioId)).every((t) => t.revogado === true)).toBe(true);
  });

  it('o token reenviado continua valendo enquanto a janela não fecha, mesmo se a 2ª resposta também se perder', async () => {
    const usuarioId = await criarUsuario();
    const valido = await criarRefresh(usuarioId, { minutosParaExpirar: 60 });
    expect((await renovar(valido)).status).toBe(200);
    expect((await renovar(valido)).status).toBe(200);

    const terceiro = await renovar(valido);

    expect(terceiro.status).toBe(200);
    expect((await renovar(terceiro.body.data.refreshToken)).status).toBe(200);
  });

  it('reuso do token antigo depois que o substituto já foi usado revoga tudo (SESSAO_COMPROMETIDA)', async () => {
    const usuarioId = await criarUsuario();
    const valido = await criarRefresh(usuarioId, { minutosParaExpirar: 60 });
    const rotacao = await renovar(valido);
    expect(rotacao.status).toBe(200);
    expect((await renovar(rotacao.body.data.refreshToken)).status).toBe(200); // o cliente legítimo seguiu em frente

    const reuso = await renovar(valido);

    expect(reuso.status).toBe(401);
    expect(reuso.body.code).toBe('SESSAO_COMPROMETIDA');
    expect((await tokensDe(usuarioId)).every((t) => t.revogado === true)).toBe(true);
    expect(await versaoSessao(usuarioId)).toBe(2);
  });

  it('reuso fora da janela de reenvio revoga tudo, mesmo com o substituto sem uso', async () => {
    const usuarioId = await criarUsuario();
    const valido = await criarRefresh(usuarioId, { minutosParaExpirar: 60 });
    const rotacao = await renovar(valido);
    expect(rotacao.status).toBe(200);
    await mockPool.query("UPDATE refresh_tokens SET substituido_em = NOW() - INTERVAL '3 minutes' WHERE token_hash = $1", [hashToken(valido)]);

    const reuso = await renovar(valido);

    expect(reuso.body.code).toBe('SESSAO_COMPROMETIDA');
    expect((await renovar(rotacao.body.data.refreshToken)).status).toBe(401);
  });

  it('depois do logout, reenviar o token antigo não ressuscita a sessão', async () => {
    const usuarioId = await criarUsuario();
    const valido = await criarRefresh(usuarioId, { minutosParaExpirar: 60 });
    const rotacao = await renovar(valido);
    await mockPool.query('UPDATE refresh_tokens SET revogado = TRUE WHERE token_hash = $1', [hashToken(rotacao.body.data.refreshToken)]);

    const reuso = await renovar(valido);

    expect(reuso.status).toBe(401);
    expect(reuso.body.code).toBe('SESSAO_COMPROMETIDA');
  });

  it('usuário desativado não renova, mesmo com refresh dentro do prazo', async () => {
    const usuarioId = await criarUsuario({ ativo: false });
    const valido = await criarRefresh(usuarioId, { minutosParaExpirar: 60 });

    const r = await renovar(valido);

    expect(r.status).toBe(401);
    expect(r.body.code).toBe('USUARIO_DESATIVADO');
    expect(await tokensDe(usuarioId)).toEqual([{ token_hash: hashToken(valido), revogado: false }]);
  });

  it('token desconhecido devolve 401 REFRESH_INVALIDO', async () => {
    const r = await renovar('x'.repeat(64));

    expect(r.status).toBe(401);
    expect(r.body.code).toBe('REFRESH_INVALIDO');
  });

  it('login apaga os refresh vencidos do usuário e mantém os revogados no prazo (detecção de roubo)', async () => {
    const usuarioId = await criarUsuario();
    const outroId = await criarUsuario();
    const { email } = (await mockPool.query('SELECT email FROM usuarios WHERE id = $1', [usuarioId])).rows[0];
    await criarRefresh(usuarioId, { minutosParaExpirar: -5 });
    await criarRefresh(usuarioId, { minutosParaExpirar: -60 * 24, revogado: true });
    const revogadoNoPrazo = await criarRefresh(usuarioId, { minutosParaExpirar: 60, revogado: true });
    const valido = await criarRefresh(usuarioId, { minutosParaExpirar: 60 });
    await criarRefresh(outroId, { minutosParaExpirar: -5 });

    const r = await request(app).post('/api/auth/login').send({ email, senha: 'TesteSegura123' });

    expect(r.status).toBe(200);
    const hashes = (await tokensDe(usuarioId)).map((t) => t.token_hash);
    expect(hashes).toHaveLength(3); // revogado no prazo + válido + o do login
    expect(hashes).toEqual(expect.arrayContaining([hashToken(revogadoNoPrazo), hashToken(valido), hashToken(r.body.data.refreshToken)]));
    expect(await tokensDe(outroId)).toHaveLength(1); // o login de um não mexe nos tokens de outro
  });
});

const path = require('path');

// O dotenv que api/index.js carrega (pode ser o da raiz, não o de backend/node_modules).
const DOTENV_DO_HANDLER = require.resolve('dotenv', { paths: [path.resolve(__dirname, '../../api')] });

describe('Inicialização serverless sem JWT_SECRET válido', () => {
  const original = process.env.JWT_SECRET;

  afterEach(() => {
    if (original === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = original;
    jest.resetModules();
  });

  function carregarHandler() {
    jest.resetModules();
    // Fora de produção o handler lê backend/.env; o mock impede que um .env local reponha o JWT_SECRET removido.
    jest.doMock(DOTENV_DO_HANDLER, () => ({ config: () => ({}) }));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    return require('../../api/index');
  }

  it.each([
    ['ausente', undefined],
    ['curto', 'curto']
  ])('JWT_SECRET %s: toda requisição responde 500 INICIALIZACAO_INDISPONIVEL e o log diz o motivo', (_nome, valor) => {
    if (valor === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = valor;

    const handler = carregarHandler();
    const res = { setHeader: jest.fn(), end: jest.fn() };
    handler({ url: '/health' }, res);

    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.end.mock.calls[0][0]).code).toBe('INICIALIZACAO_INDISPONIVEL');
    const registrado = console.error.mock.calls.map((c) => JSON.stringify(c)).join(' ');
    expect(registrado).toContain('JWT_SECRET');
    console.error.mockRestore();
  });

  it('JWT_SECRET válido: a função inicializa sem erro', () => {
    process.env.JWT_SECRET = 'segredo_de_teste_super_seguro_1234567890';
    const handler = carregarHandler();
    expect(typeof handler).toBe('function');
    expect(console.error).not.toHaveBeenCalled();
    console.error.mockRestore();
  });
});

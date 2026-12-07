const fs = require('fs');
const path = require('path');
const vm = require('vm');

const frontend = path.resolve(__dirname, '../../frontend');
const ler = (arquivo) => fs.readFileSync(path.join(frontend, 'js', arquivo), 'utf8');

function sandboxBase(extra = {}) {
  return vm.createContext({
    document: {
      getElementById: () => null,
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener: jest.fn()
    },
    window: { scrollTo: jest.fn(), addEventListener: jest.fn(), location: { hash: '' } },
    localStorage: { getItem: jest.fn(), setItem: jest.fn(), removeItem: jest.fn() },
    sessionStorage: { getItem: jest.fn(), setItem: jest.fn(), removeItem: jest.fn() },
    URLSearchParams,
    ...extra
  });
}

describe('api.js parseResponse', () => {
  it('repassa status e retryAfter e converte mensagem em message num 429', async () => {
    const context = sandboxBase();
    vm.runInContext(ler('api.js') + '\nglobalThis.apiReal = API;', context);
    const res = {
      ok: false,
      status: 429,
      headers: { get: (nome) => ({ 'content-type': 'application/json', 'retry-after': '60' }[nome] || null) },
      json: async () => ({ erro: 'rate_limit', mensagem: 'Muitas tentativas.' })
    };
    const corpo = await context.apiReal.parseResponse(res);
    expect(corpo).toMatchObject({
      success: false,
      status: 429,
      retryAfter: 60,
      message: 'Muitas tentativas.'
    });
  });
});

describe('api.js: renovação do token no 401', () => {
  /** Roda API.request('/contagens') com o 1º fetch em 401 e o refresh no comportamento dado. */
  async function pedirComRefresh(refresh, reenvio) {
    const guardado = { accessToken: 'velho', refreshToken: 'refresh-1' };
    const sessionStorage = {
      getItem: jest.fn((chave) => guardado[chave] ?? null),
      setItem: jest.fn((chave, valor) => { guardado[chave] = valor; }),
      removeItem: jest.fn((chave) => { delete guardado[chave]; })
    };
    const fetch = jest.fn(async (url) => {
      if (url.endsWith('/auth/refresh')) return refresh();
      return fetch.reenviado ? reenvio() : (fetch.reenviado = true, { status: 401, ok: false });
    });
    const Auth = { deslogar: jest.fn() };
    const showToast = jest.fn();
    const context = sandboxBase({ fetch, sessionStorage, Auth, showToast, setTimeout, clearTimeout, AbortController, console: { error: jest.fn(), warn: jest.fn() } });
    vm.runInContext(ler('api.js') + '\nglobalThis.apiReal = API;', context);
    const resposta = await context.apiReal.request('/contagens', { method: 'GET' });
    return { resposta, guardado, Auth, showToast, fetch };
  }

  /** fetch que nunca responde e rejeita com AbortError quando o signal aborta (como o do navegador). */
  function fetchPendurado() {
    return jest.fn((url, opcoes) => new Promise((resolve, reject) => {
      opcoes.signal.addEventListener('abort', () => {
        const erro = new Error('The operation was aborted');
        erro.name = 'AbortError';
        reject(erro);
      });
    }));
  }

  function apiComFetch(fetch, extra = {}) {
    const guardado = { accessToken: 'velho', refreshToken: 'refresh-1' };
    const sessionStorage = {
      getItem: jest.fn((chave) => guardado[chave] ?? null),
      setItem: jest.fn((chave, valor) => { guardado[chave] = valor; }),
      removeItem: jest.fn((chave) => { delete guardado[chave]; })
    };
    const Auth = { deslogar: jest.fn() };
    const showToast = jest.fn();
    const context = sandboxBase({ fetch, sessionStorage, Auth, showToast, setTimeout, clearTimeout, AbortController, console: { error: jest.fn(), warn: jest.fn() }, ...extra });
    vm.runInContext(ler('api.js') + '\nglobalThis.apiReal = API;', context);
    context.apiReal.timeoutMs = 20;
    return { api: context.apiReal, guardado, Auth, showToast };
  }

  it('requisição que pendura passa do tempo: aborta, avisa a demora, devolve null e não desloga', async () => {
    const { api, Auth, showToast } = apiComFetch(fetchPendurado());
    const resposta = await api.request('/contagens/1/salvar-progresso', { method: 'PUT' });
    expect(resposta).toBeNull();
    expect(Auth.deslogar).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('demorou demais'), 'error');
  });

  it('refresh que pendura: não trava, mantém os tokens e avisa a demora', async () => {
    const fetchRefreshPendurado = jest.fn((url, opcoes) => {
      if (!url.endsWith('/auth/refresh')) return Promise.resolve({ status: 401, ok: false });
      return fetchPendurado()(url, opcoes);
    });
    const { api, guardado, Auth, showToast } = apiComFetch(fetchRefreshPendurado);
    const resposta = await api.request('/contagens', { method: 'GET' });
    expect(resposta).toBeNull();
    expect(api.isRefreshing).toBe(false);
    expect(Auth.deslogar).not.toHaveBeenCalled();
    expect(guardado.refreshToken).toBe('refresh-1');
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('demorou demais'), 'error');
  });

  it('upload que pendura: aborta e avisa a demora', async () => {
    const { api, showToast } = apiComFetch(fetchPendurado());
    const resposta = await api.upload('/relatorios', {});
    expect(resposta).toBeNull();
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('demorou demais'), 'error');
  });

  it('resposta que chega a tempo não é abortada', async () => {
    const final = { status: 200, ok: true };
    const { api, showToast } = apiComFetch(jest.fn(async () => final));
    expect(await api.request('/contagens', { method: 'GET' })).toBe(final);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('refresh falha por rede: não desloga, não apaga tokens e avisa sem conexão', async () => {
    const { resposta, guardado, Auth, showToast } = await pedirComRefresh(() => { throw new TypeError('Failed to fetch'); });
    expect(resposta).toBeNull();
    expect(Auth.deslogar).not.toHaveBeenCalled();
    expect(guardado.refreshToken).toBe('refresh-1');
    expect(guardado.accessToken).toBe('velho');
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('conectar ao servidor'), 'error');
  });

  it.each([503, 429])('refresh responde %i: mantém a sessão e não desloga', async (status) => {
    const { resposta, guardado, Auth } = await pedirComRefresh(() => ({ status, ok: false }));
    expect(resposta).toBeNull();
    expect(Auth.deslogar).not.toHaveBeenCalled();
    expect(guardado.refreshToken).toBe('refresh-1');
  });

  it('refresh responde 401: apaga os tokens e desloga', async () => {
    const { resposta, guardado, Auth } = await pedirComRefresh(() => ({ status: 401, ok: false }));
    expect(resposta).toBeNull();
    expect(Auth.deslogar).toHaveBeenCalledTimes(1);
    expect(guardado.refreshToken).toBeUndefined();
    expect(guardado.accessToken).toBeUndefined();
  });

  it('refresh responde 403: também desloga', async () => {
    const { Auth } = await pedirComRefresh(() => ({ status: 403, ok: false }));
    expect(Auth.deslogar).toHaveBeenCalledTimes(1);
  });

  it('refresh ok: guarda os novos tokens e reenvia com o token novo', async () => {
    const final = { status: 200, ok: true };
    const { resposta, guardado, Auth, fetch } = await pedirComRefresh(
      () => ({ status: 200, ok: true, json: async () => ({ data: { accessToken: 'novo', refreshToken: 'refresh-2' } }) }),
      () => final
    );
    expect(resposta).toBe(final);
    expect(Auth.deslogar).not.toHaveBeenCalled();
    expect(guardado).toMatchObject({ accessToken: 'novo', refreshToken: 'refresh-2' });
    expect(fetch.mock.calls.at(-1)[1].headers.Authorization).toBe('Bearer novo');
  });

  it('rede cai no reenvio depois do refresh: avisa e devolve null em vez de rejeitar', async () => {
    const { resposta, Auth, showToast } = await pedirComRefresh(
      () => ({ status: 200, ok: true, json: async () => ({ data: { accessToken: 'novo', refreshToken: 'refresh-2' } }) }),
      () => { throw new TypeError('Failed to fetch'); }
    );
    expect(resposta).toBeNull();
    expect(Auth.deslogar).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('conectar ao servidor'), 'error');
  });
});

describe('app.js: rotas e ajuda contextual', () => {
  let context;

  beforeAll(() => {
    context = sandboxBase();
    vm.runInContext(
      ler('utils.js') + '\n' + ler('app.js') + '\nglobalThis.rotas = ROTAS_TELAS; globalThis.ajuda = AJUDA_CONTEXTUAL;',
      context
    );
  });

  it('ROTAS_TELAS tem hash e título únicos por tela', () => {
    const entradas = Object.values(context.rotas);
    expect(entradas.length).toBeGreaterThan(5);
    const hashes = entradas.map(([hash]) => hash).filter(Boolean);
    const titulos = entradas.map(([, titulo]) => titulo);
    expect(new Set(hashes).size).toBe(hashes.length);
    expect(new Set(titulos).size).toBe(titulos.length);
    for (const [hash, titulo] of entradas) {
      if (hash) expect(hash).toMatch(/^#[a-z0-9-]+$/);
      expect(titulo.trim()).not.toBe('');
    }
    // Só o login fica com URL limpa.
    expect(Object.keys(context.rotas).filter((id) => !context.rotas[id][0])).toEqual(['screen-login']);
  });

  it('a ajuda da tela de contagem não manda consultar o saldo antes de finalizar', () => {
    const texto = context.ajuda['screen-contagem'].join(' ').toLowerCase();
    expect(texto).not.toContain('saldo de referência');
    expect(texto).not.toMatch(/saldo|consult/);
    expect(texto).toContain('salvar contagem do produtor');
  });
});

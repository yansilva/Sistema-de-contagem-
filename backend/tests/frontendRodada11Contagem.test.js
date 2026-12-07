const fs = require('fs');
const path = require('path');
const vm = require('vm');

/**
 * Rodada 11 (frontend): abrir um produtor rebusca a contagem e avisa de itens já contados;
 * o digitado e não salvo vai para o sessionStorage e volta ao reabrir o produtor.
 * Executa o contagens.js de produção num contexto vm com stubs de DOM, API e sessionStorage.
 */

const js = (arquivo) => fs.readFileSync(path.resolve(__dirname, '../../frontend/js', arquivo), 'utf8');

function criarTela() {
  const elementos = {};
  const bloco = {
    open: false,
    showModal() { this.open = true; },
    close() { this.open = false; },
    querySelector: () => null,
    style: { setProperty() {} },
    scrollTop: 0
  };
  const elemento = (id) => {
    if (id === 'bloco-produtos-contagem') return bloco;
    return (elementos[id] ||= {
      id, hidden: false, disabled: false, innerHTML: '', textContent: '', value: '',
      style: {}, classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {}, removeAttribute() {}, focus() {}, closest: () => null,
      open: false, showModal() { this.open = true; }, close() { this.open = false; }
    });
  };
  return {
    elementos,
    bloco,
    document: {
      getElementById: elemento,
      querySelectorAll: () => [],
      querySelector: () => null,
      contains: () => true,
      addEventListener() {}
    }
  };
}

function produto(id, quantidade = null) {
  return { id: `i-${id}`, produto_id: id, codigo: id.toUpperCase(), nome: `Queijo ${id}`, quantidade_contada: quantidade, quantidade_vencida: 0 };
}

function contagemDe(produtos, extra = {}) {
  return { id: 'c1', tipo: 'geral', status: 'em_andamento', estoque_desatualizado: false, fornecedores: [{ fornecedor: 'Produtor', produtos }], ...extra };
}

function carregar({ get, usuario = { id: 'u1' } } = {}) {
  const tela = criarTela();
  const armazenado = {};
  const sessionStorage = {
    getItem: jest.fn((chave) => (chave in armazenado ? armazenado[chave] : null)),
    setItem: jest.fn((chave, valor) => { armazenado[chave] = String(valor); }),
    removeItem: jest.fn((chave) => { delete armazenado[chave]; })
  };
  // Object.keys(sessionStorage) no navegador lista as chaves guardadas; aqui o stub as expõe do mesmo jeito.
  const api = {
    get: jest.fn(get || (async () => ({ success: true, data: { contagem: contagemDe([produto('p1'), produto('p2')]) } }))),
    put: jest.fn(async () => ({ success: true }))
  };
  const ctx = {
    document: tela.document, API: api, showToast: jest.fn(), showScreen: jest.fn(), Auth: { usuario },
    sessionStorage, console
  };
  vm.createContext(ctx);
  vm.runInContext(js('utils.js'), ctx);
  ctx.showToast = jest.fn(); // utils.js define o showToast real; aqui ele só registra a chamada
  vm.runInContext(js('contagens.js') + '\nthis.Contagens = Contagens;', ctx);
  const C = ctx.Contagens;
  C.contagemId = 'c1';
  C.tipoAtual = 'geral';
  C.aplicarDadosSessao(contagemDe([produto('p1'), produto('p2')]));
  // sessionStorage de verdade lista as chaves guardadas; o stub reproduz isso para removerRascunhosDaContagem.
  Object.defineProperty(sessionStorage, 'keys', { value: () => Object.keys(armazenado), enumerable: false });
  return { C, api, ctx, tela, armazenado, sessionStorage };
}

const CHAVE = 'contagem-rascunho:c1:Produtor';

describe('Rascunho do que foi digitado e não salvo (sessionStorage)', () => {
  it('guarda a digitação a cada input, por contagem e produtor', () => {
    const { C, armazenado } = carregar();
    C.selecionarFornecedor('Produtor');
    C.atualizarQuantidadeItem(0, '7');
    C.atualizarQuantidadeItem(1, '');
    expect(JSON.parse(armazenado[CHAVE])).toEqual({ u: 'u1', itens: { p1: { q: '7', v: '0' }, p2: { q: '', v: '0' } } });
  });

  it('guarda também os vencidos digitados', () => {
    const { C, armazenado } = carregar();
    C.selecionarFornecedor('Produtor');
    C.atualizarQuantidadeItem(0, '10');
    C.atualizarVencidos(0, '2');
    expect(JSON.parse(armazenado[CHAVE]).itens.p1).toEqual({ q: '10', v: '2' });
  });

  it('reabrir o produtor depois de recarregar a página restaura o digitado e avisa', () => {
    const { C, armazenado, ctx } = carregar();
    armazenado[CHAVE] = JSON.stringify({ u: 'u1', itens: { p1: { q: '7', v: '3' } } });

    C.selecionarFornecedor('Produtor');

    const p1 = C.itensFornecedor[0];
    expect(p1.quantidade_contada).toBe(7);
    expect(p1.fisicoTexto).toBe('7');
    expect(p1.quantidade_vencida).toBe(3);
    expect(p1.vencidosAbertos).toBe(true);
    expect(C.itensTocados.has('p1')).toBe(true);
    expect(C.itensTocados.has('p2')).toBe(false);
    expect(C.edicaoPendente).toBe(true);
    expect(ctx.showToast).toHaveBeenCalledWith(expect.stringContaining('1 quantidade digitada voltou'), 'info');
  });

  it('item que já está igual no servidor não volta (nada a salvar) e o rascunho some', () => {
    const { C, armazenado, ctx } = carregar();
    armazenado[CHAVE] = JSON.stringify({ u: 'u1', itens: { p1: { q: '', v: '0' } } });

    C.selecionarFornecedor('Produtor');

    expect(C.itensTocados.size).toBe(0);
    expect(C.edicaoPendente).toBe(false);
    expect(armazenado[CHAVE]).toBeUndefined();
    expect(ctx.showToast).not.toHaveBeenCalled();
  });

  it('texto inválido restaurado fica marcado para correção', () => {
    const { C, armazenado } = carregar();
    armazenado[CHAVE] = JSON.stringify({ u: 'u1', itens: { p1: { q: '1,5', v: '0' } } });
    C.selecionarFornecedor('Produtor');
    expect(C.entradasInvalidas.has(0)).toBe(true);
    expect(C.itensFornecedor[0].quantidade_contada).toBeNull();
  });

  it('rascunho de outro usuário da mesma aba é ignorado', () => {
    const { C, armazenado } = carregar({ usuario: { id: 'u2' } });
    armazenado[CHAVE] = JSON.stringify({ u: 'u1', itens: { p1: { q: '7', v: '0' } } });
    C.selecionarFornecedor('Produtor');
    expect(C.itensFornecedor[0].quantidade_contada).toBeNull();
    expect(C.itensTocados.size).toBe(0);
  });

  it('rascunho corrompido não quebra a abertura do produtor', () => {
    const { C, armazenado } = carregar();
    armazenado[CHAVE] = '{não é json';
    expect(() => C.selecionarFornecedor('Produtor')).not.toThrow();
    expect(C.itensTocados.size).toBe(0);
  });

  it('autosave bem-sucedido tira o item do rascunho; com tudo salvo a chave é apagada', async () => {
    const { C, armazenado } = carregar();
    C.selecionarFornecedor('Produtor');
    C.atualizarQuantidadeItem(0, '5');
    expect(armazenado[CHAVE]).toBeDefined();

    expect(await C.salvarItemAutomatico(0)).toBe(true);

    expect(armazenado[CHAVE]).toBeUndefined();
  });

  it('autosave que falha por rede mantém o rascunho', async () => {
    const { C, api, armazenado } = carregar();
    api.put.mockResolvedValueOnce(null);
    C.selecionarFornecedor('Produtor');
    C.atualizarQuantidadeItem(0, '5');

    expect(await C.salvarItemAutomatico(0)).toBe(false);

    expect(JSON.parse(armazenado[CHAVE]).itens.p1.q).toBe('5');
  });

  it('salvar o produtor apaga o rascunho', async () => {
    const { C, armazenado } = carregar();
    C.selecionarFornecedor('Produtor');
    C.atualizarQuantidadeItem(0, '5');
    C.atualizarQuantidadeItem(1, '6');

    expect(await C.salvarProgressoAtual()).toBe(true);

    expect(armazenado[CHAVE]).toBeUndefined();
  });

  it('descartar as alterações apaga o rascunho antes de reabrir o produtor', async () => {
    const { C, armazenado } = carregar();
    C.selecionarFornecedor('Produtor');
    C.atualizarQuantidadeItem(0, '5');
    C.acaoAposEdicao = null;
    await C.resolverEdicao('descartar');
    expect(armazenado[CHAVE]).toBeUndefined();
    expect(C.itensFornecedor[0].quantidade_contada).toBeNull();
  });

  it('sem sessionStorage disponível a digitação segue em memória sem erro', () => {
    const { C, ctx } = carregar();
    ctx.sessionStorage.setItem = () => { throw new Error('QuotaExceededError'); };
    C.selecionarFornecedor('Produtor');
    expect(() => C.atualizarQuantidadeItem(0, '5')).not.toThrow();
    expect(C.itensFornecedor[0].quantidade_contada).toBe(5);
  });
});

describe('Abrir produtor: rebusca a contagem e avisa de itens já contados', () => {
  const aviso = (tela) => tela.elementos['contagem-aviso-existente'];

  it('GET da contagem antes de abrir: mostra o que o colega salvou e avisa', async () => {
    const colega = contagemDe([produto('p1', 12), produto('p2')]);
    const { C, api, tela } = carregar({ get: async () => ({ success: true, data: { contagem: colega } }) });

    await C.abrirFornecedor('Produtor');

    expect(api.get).toHaveBeenCalledWith('/contagens/c1');
    expect(C.fornecedorAtual).toBe('Produtor');
    expect(C.itensFornecedor[0].quantidade_contada).toBe(12);
    expect(C.itensFornecedor[0].salvoQuantidade).toBe(12);
    expect(tela.bloco.open).toBe(true);
    expect(aviso(tela).hidden).toBe(false);
    expect(tela.elementos['contagem-aviso-existente-texto'].textContent).toContain('1 item de 2 deste produtor já tinha contagem salva');
  });

  it('itens que este aparelho salvou não geram aviso ao reabrir', async () => {
    const { C, api, tela } = carregar();
    C.selecionarFornecedor('Produtor');
    C.atualizarQuantidadeItem(0, '5');
    await C.salvarItemAutomatico(0);
    C.fecharFornecedor();
    api.get.mockResolvedValue({ success: true, data: { contagem: contagemDe([produto('p1', 5), produto('p2')]) } });

    await C.abrirFornecedor('Produtor');

    expect(C.itensFornecedor[0].quantidade_contada).toBe(5);
    expect(aviso(tela).hidden).toBe(true);
  });

  it('se outra pessoa mudou o valor que este aparelho salvou, avisa de novo', async () => {
    const { C, api, tela } = carregar();
    C.selecionarFornecedor('Produtor');
    C.atualizarQuantidadeItem(0, '5');
    await C.salvarItemAutomatico(0);
    C.fecharFornecedor();
    api.get.mockResolvedValue({ success: true, data: { contagem: contagemDe([produto('p1', 9), produto('p2')]) } });

    await C.abrirFornecedor('Produtor');

    expect(C.itensFornecedor[0].quantidade_contada).toBe(9);
    expect(aviso(tela).hidden).toBe(false);
  });

  it('sem rede abre com os dados da tela, sem aviso e sem erro', async () => {
    const { C, tela } = carregar({ get: async () => null });
    await C.abrirFornecedor('Produtor');
    expect(C.fornecedorAtual).toBe('Produtor');
    expect(tela.bloco.open).toBe(true);
    expect(aviso(tela).hidden).toBe(true);
    expect(C._abrindoProdutor).toBe(false);
  });

  it('erro do servidor abre com os dados da tela e explica', async () => {
    const { C, ctx } = carregar({ get: async () => ({ success: false, message: 'x' }) });
    await C.abrirFornecedor('Produtor');
    expect(C.fornecedorAtual).toBe('Produtor');
    expect(ctx.showToast).toHaveBeenCalledWith(expect.stringContaining('Abrindo com os dados desta tela'), 'info');
  });

  it('exceção na busca também abre o produtor', async () => {
    const { C } = carregar({ get: async () => { throw new Error('rede'); } });
    await C.abrirFornecedor('Produtor');
    expect(C.fornecedorAtual).toBe('Produtor');
    expect(C._abrindoProdutor).toBe(false);
  });

  it('com digitação pendente no mesmo produtor reabre sem buscar (não sobrescreve o digitado)', async () => {
    const { C, api } = carregar();
    C.selecionarFornecedor('Produtor');
    C.atualizarQuantidadeItem(0, '8');
    C.fecharFornecedor();
    api.get.mockClear();

    await C.abrirFornecedor('Produtor');

    expect(api.get).not.toHaveBeenCalled();
    expect(C.itensFornecedor[0].quantidade_contada).toBe(8);
  });

  it('contagem finalizada por outra pessoa leva ao resultado', async () => {
    const { C, ctx } = carregar({ get: async () => ({ success: true, data: { contagem: contagemDe([produto('p1', 1)], { status: 'finalizada' }) } }) });
    C.exibirResultado = jest.fn();
    await C.abrirFornecedor('Produtor');
    expect(C.exibirResultado).toHaveBeenCalledWith('c1');
    expect(ctx.showToast).toHaveBeenCalledWith('Esta contagem já foi finalizada.', 'info');
    expect(C._abrindoProdutor).toBe(false);
  });

  it('toques repetidos no cartão fazem uma busca só', async () => {
    let liberar;
    const espera = new Promise((resolve) => { liberar = resolve; });
    const { C, api } = carregar({ get: async () => { await espera; return { success: true, data: { contagem: contagemDe([produto('p1'), produto('p2')]) } }; } });
    const a = C.abrirFornecedor('Produtor');
    const b = C.abrirFornecedor('Produtor');
    liberar();
    await Promise.all([a, b]);
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it('o cartão do produtor chama abrirFornecedor', () => {
    expect(js('events.js')).toContain("Contagens.abrirFornecedor(element.dataset.produtor)");
  });
});

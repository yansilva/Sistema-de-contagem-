const fs = require('fs');
const path = require('path');
const vm = require('vm');

/**
 * Importar catálogo (planilha): mapeamento das colunas e aviso de linhas ignoradas.
 * Executa o produtos.js de produção com um leitor de Excel falso que devolve as linhas dadas.
 */

const js = (arquivo) => fs.readFileSync(path.resolve(__dirname, '../../frontend/js', arquivo), 'utf8');

async function importar(linhas, { modo = 'mesclar' } = {}) {
  class FileReaderFalso {
    readAsArrayBuffer() { this.onload({ target: { result: new ArrayBuffer(0) } }); }
  }
  const ctx = {
    document: { getElementById: () => null, querySelectorAll: () => [], addEventListener() {} },
    FileReader: FileReaderFalso,
    Uint8Array,
    API: { post: jest.fn(async () => ({ success: true, message: 'ok' })) },
    confirmarAcao: jest.fn(async () => modo),
    console
  };
  vm.createContext(ctx);
  vm.runInContext(js('utils.js'), ctx);
  ctx.showToast = jest.fn();
  vm.runInContext(js('produtos.js') + '\nthis.Produtos = Produtos;', ctx);
  ctx.Produtos.carregarLeitorExcel = async () => ({
    read: () => ({ SheetNames: ['Planilha'], Sheets: { Planilha: {} } }),
    utils: { sheet_to_json: () => linhas }
  });
  ctx.Produtos.carregar = jest.fn();
  const entrada = { files: [{ name: 'catalogo.xlsx' }], value: 'catalogo.xlsx' };
  await ctx.Produtos.importarExcel(entrada);
  await new Promise((resolve) => setTimeout(resolve, 5));
  return ctx;
}

describe('Importar catálogo por planilha', () => {
  it('coluna "Produtor" é o fornecedor e "Nome" é o nome do produto', async () => {
    const ctx = await importar([
      { 'Código': 'A1', Produtor: 'Fazenda Sol', Nome: 'Queijo Minas' },
      { 'Código': 'A2', Produtor: 'Fazenda Lua', Nome: 'Queijo Coalho' }
    ]);
    expect(ctx.API.post).toHaveBeenCalledWith('/produtos/importar', {
      modo: 'mesclar',
      produtos: [
        { codigo: 'A1', nome: 'Queijo Minas', fornecedor: 'Fazenda Sol' },
        { codigo: 'A2', nome: 'Queijo Coalho', fornecedor: 'Fazenda Lua' }
      ]
    });
  });

  it('a ordem das colunas não troca nome por produtor', async () => {
    const ctx = await importar([{ Produtor: 'Fazenda Sol', 'Código': 'A1', Nome: 'Queijo Minas' }]);
    expect(ctx.API.post.mock.calls[0][1].produtos[0]).toEqual({ codigo: 'A1', nome: 'Queijo Minas', fornecedor: 'Fazenda Sol' });
  });

  it('cabeçalhos "Produto" e "Fornecedor" continuam funcionando', async () => {
    const ctx = await importar([{ SKU: 'B1', Produto: 'Queijo Prato', Fornecedor: 'Laticínio X', Estoque: '4' }]);
    expect(ctx.API.post.mock.calls[0][1].produtos[0]).toEqual({ codigo: 'B1', nome: 'Queijo Prato', fornecedor: 'Laticínio X', estoque_atual: 4 });
  });

  it('sem coluna de estoque a chave estoque_atual não vai', async () => {
    const ctx = await importar([{ 'Código': 'A1', Produtor: 'F', Nome: 'N' }]);
    expect(ctx.API.post.mock.calls[0][1].produtos[0]).not.toHaveProperty('estoque_atual');
  });

  it('diz no diálogo quantas linhas serão ignoradas e por quê', async () => {
    const ctx = await importar([
      { 'Código': 'A1', Produtor: 'F', Nome: 'N1' },
      { 'Código': 'A2', Produtor: '', Nome: 'N2' },
      { 'Código': '', Produtor: 'F', Nome: 'N3' },
      { 'Código': 'A4', Produtor: 'F', Nome: 'N4' }
    ]);
    const { mensagem } = ctx.confirmarAcao.mock.calls[0][0];
    expect(mensagem).toContain('2 produtos válidos');
    expect(mensagem).toContain('2 linhas foram ignoradas por falta de código, nome ou fornecedor');
    expect(ctx.API.post.mock.calls[0][1].produtos).toHaveLength(2);
  });

  it('uma linha ignorada usa o singular', async () => {
    const ctx = await importar([
      { 'Código': 'A1', Produtor: 'F', Nome: 'N1' },
      { 'Código': 'A2', Produtor: '', Nome: 'N2' }
    ]);
    expect(ctx.confirmarAcao.mock.calls[0][0].mensagem).toContain('1 linha foi ignorada');
  });

  it('planilha toda válida não menciona linhas ignoradas', async () => {
    const ctx = await importar([{ 'Código': 'A1', Produtor: 'F', Nome: 'N1' }]);
    expect(ctx.confirmarAcao.mock.calls[0][0].mensagem).not.toContain('ignorada');
  });

  it('cancelar a importação não chama a API', async () => {
    const ctx = await importar([{ 'Código': 'A1', Produtor: 'F', Nome: 'N1' }], { modo: null });
    expect(ctx.API.post).not.toHaveBeenCalled();
  });
});

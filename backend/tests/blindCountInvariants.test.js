const {
  serializeItem,
  serializeContagemDetalhe
} = require('../src/serializers/contagemSerializer');

// O serializador não olha o papel: a contagem cega vale igual para funcionário e administrador.
describe('Invariantes de Contagem Cega (Blind Count Security)', () => {
  const rawItem = {
    id: 'item-01',
    produto_id: 'prod-01',
    codigo: 'SKU-MELATO-250',
    nome: 'Melato de Figo Araci 250g',
    estoque_referencia: 42,
    quantidade_contada: 40,
    diferenca: -2,
    situacao: 'falta',
    contado_em: '2026-09-14T10:00:00Z'
  };

  const rawFornecedor = {
    id: 'forn-01',
    fornecedor: 'Araci Alimentos',
    tem_diferenca: true,
    produtos: [rawItem]
  };

  const rawContagemAberta = {
    id: 'cont-01',
    iniciado_em: '2026-09-14T09:00:00Z',
    finalizado_em: null,
    status: 'em_andamento',
    tem_diferenca: false,
    iniciado_por_nome: 'Gerente Geral'
  };

  const rawContagemFinalizada = {
    id: 'cont-01',
    iniciado_em: '2026-09-14T09:00:00Z',
    finalizado_em: '2026-09-14T11:00:00Z',
    status: 'finalizada',
    tem_diferenca: true,
    iniciado_por_nome: 'Gerente Geral'
  };

  describe('Invariante 1: Referência oculta até a finalização', () => {
    it('contagem ABERTA não entrega estoque_referencia (nem ao administrador)', () => {
      const item = serializeItem(rawItem, false);
      expect(item).not.toHaveProperty('estoque_referencia');
      expect(item.estoque_referencia).toBeUndefined();
    });

    it('contagem FINALIZADA entrega estoque_referencia', () => {
      const item = serializeItem(rawItem, true);
      expect(item.estoque_referencia).toBe(42);
    });
  });

  describe('Invariante 2: Ocultação de diferenças e situações durante contagem aberta', () => {
    it('contagem ABERTA não entrega diferenca nem situacao', () => {
      const item = serializeItem(rawItem, false);
      expect(item).not.toHaveProperty('diferenca');
      expect(item).not.toHaveProperty('situacao');
      expect(item).not.toHaveProperty('sem_diferenca');
    });

    it('contagem ABERTA não mostra o sinal tem_diferenca no cabeçalho nem no fornecedor', () => {
      const contagem = serializeContagemDetalhe(rawContagemAberta, [rawFornecedor]);
      expect(contagem.tem_diferenca).toBeUndefined();
      expect(contagem.fornecedores[0].tem_diferenca).toBeUndefined();
    });
  });

  describe('Invariante 3: Liberação controlada de divergências apenas pós-finalização', () => {
    it('contagem FINALIZADA entrega referência, diferença e situação', () => {
      const item = serializeItem(rawItem, true);
      expect(item.diferenca).toBe(-2);
      expect(item.situacao).toBe('falta');
      expect(item.sem_diferenca).toBe(false);
      expect(item.estoque_referencia).toBe(42);
    });

    it('Serialização completa da contagem respeita as invariantes estruturais', () => {
      const contagem = serializeContagemDetalhe(rawContagemFinalizada, [rawFornecedor]);
      expect(contagem.status).toBe('finalizada');
      expect(contagem.tem_diferenca).toBe(true);
      expect(contagem.fornecedores[0]).not.toHaveProperty('contado_em');
      expect(contagem.fornecedores[0].produtos[0].codigo).toBe('SKU-MELATO-250');
      expect(contagem.fornecedores[0].produtos[0].quantidade_contada).toBe(40);
      expect(contagem.fornecedores[0].produtos[0].diferenca).toBe(-2);
      expect(contagem.fornecedores[0].produtos[0].estoque_referencia).toBe(42);
    });
  });
});

 describe('Modalidade e snapshots legados',()=>{
  it('registros antigos sem tipo continuam gerais e peças propagam modo aos itens',()=>{
    const {serializeContagemDetalhe}=require('../src/serializers/contagemSerializer');
    const fornecedor={tem_diferenca:true,produtos:[{quantidade_contada:0,estoque_referencia:17,diferenca:-17,situacao:'falta'}]};
    const geral=serializeContagemDetalhe({status:'finalizada'},[fornecedor]);
    expect(geral.tipo).toBe('geral');expect(geral.fornecedores[0].produtos[0].estoque_referencia).toBe(17);
    const pecas=serializeContagemDetalhe({tipo:'pecas_queijo',status:'finalizada'},[fornecedor]);
    expect(pecas.fornecedores[0].produtos[0]).not.toHaveProperty('estoque_referencia');
  });
 });

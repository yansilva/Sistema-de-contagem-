/**
 * Módulo de Histórico de Contagens e Auditoria (Back-office)
 */
const Historico = {
  contagens: [],
  idsEmAberto: [],
  // Paginação como a de Consulta: o servidor só devolve a página pedida e "Próxima" existe se a página veio cheia.
  pagina: 1,
  limite: 20,
  temProxima: false,
  _requisicao: 0,

  /** Só o administrador da empresa (e papéis legados) apaga; super_admin e funcionário não. */
  podeApagar() {
    const papel = typeof Auth !== 'undefined' ? Auth.usuario?.papel : null;
    return ['administrador', 'gestor', 'admin'].includes(papel);
  },

  /** Busca todos os ids em andamento (a lista padrão traz só 20) e atualiza o botão em lote. */
  async carregarEmAberto() {
    this.idsEmAberto = [];
    if (this.podeApagar()) {
      try {
        const res = await API.get('/contagens?status=em_andamento&limit=100');
        if (res?.success && Array.isArray(res.data?.contagens)) {
          this.idsEmAberto = res.data.contagens.map(c => c.id);
        }
      } catch (err) { /* sem lote: o botão fica oculto */ }
    }
    this.atualizarLote();
  },

  atualizarLote() {
    const bloco = document.getElementById('historico-lote');
    const texto = document.getElementById('historico-lote-texto');
    const n = this.idsEmAberto.length;
    if (texto) texto.textContent = `Apagar contagens em aberto (${n})`;
    if (bloco) bloco.hidden = !(this.podeApagar() && n > 0);
  },

  /** Recarrega lista, KPIs, dashboard e semana depois de apagar. */
  async aposApagar() {
    await this.carregar();
    if (typeof carregarBackofficeKPIs === 'function') carregarBackofficeKPIs(true);
    if (typeof carregarDashboard === 'function') carregarDashboard();
    if (typeof Semana !== 'undefined' && typeof Semana.invalidar === 'function') Semana.invalidar();
    // Depois do re-render o foco ficaria no body: devolve a um alvo estável do Histórico
    const lote = document.getElementById('btn-historico-apagar-em-aberto');
    const blocoLote = document.getElementById('historico-lote');
    const contador = document.getElementById('historico-counter');
    // O botão fica desabilitado durante a exclusão em lote: foco em elemento desabilitado não funciona
    if (lote && lote.disabled) { lote.disabled = false; lote.removeAttribute('aria-busy'); }
    const alvo = lote && blocoLote && !blocoLote.hidden ? lote : contador;
    if (alvo && typeof alvo.focus === 'function') {
      if (alvo === contador) alvo.setAttribute('tabindex', '-1');
      alvo.focus();
    }
  },

  async apagar(id, botao) {
    if (!this.podeApagar() || !id) return;
    const confirmado = await confirmarAcao({
      titulo: 'Apagar contagem em andamento?',
      mensagem: 'O progresso já registrado pelo funcionário será perdido. Esta ação não pode ser desfeita.',
      confirmar: 'Apagar contagem',
      cancelar: 'Cancelar',
      perigo: true
    });
    if (!confirmado) return;

    if (botao) { botao.disabled = true; botao.setAttribute('aria-busy', 'true'); }
    let res;
    try {
      res = await API.delete('/contagens/' + encodeURIComponent(id));
    } catch (err) {
      res = null;
    }
    if (!res || !res.success) {
      if (botao) { botao.disabled = false; botao.removeAttribute('aria-busy'); }
      if (res?.status === 409 || res?.code === 'CONTAGEM_NAO_EM_ANDAMENTO') {
        showToast('Esta contagem já foi finalizada e não pode ser apagada.', 'error');
        await this.aposApagar();
      } else if (res?.status === 404 || res?.code === 'CONTAGEM_NAO_ENCONTRADA') {
        showToast('Contagem não encontrada.', 'error');
        await this.aposApagar();
      } else {
        showToast(res?.message || 'Não foi possível apagar a contagem. Tente novamente.', 'error');
      }
      return;
    }
    showToast('Contagem apagada.', 'success');
    await this.aposApagar();
  },

  async apagarEmAberto() {
    if (!this.podeApagar() || this._apagandoLote) return;
    const ids = [...this.idsEmAberto];
    const total = ids.length;
    if (total === 0) return;
    const confirmado = await confirmarAcao({
      titulo: `Apagar ${pluralizar(total, 'contagem', 'contagens')} em andamento?`,
      mensagem: 'O progresso registrado nessas contagens será perdido. Esta ação não pode ser desfeita. Contagens com progresso salvo recentemente também serão apagadas.',
      confirmar: 'Apagar contagens',
      cancelar: 'Cancelar',
      perigo: true
    });
    if (!confirmado) return;

    this._apagandoLote = true;
    const botao = document.getElementById('btn-historico-apagar-em-aberto');
    if (botao) { botao.disabled = true; botao.setAttribute('aria-busy', 'true'); }
    try {
      let res;
      try { res = await API.delete('/contagens/em-andamento', { ids }); } catch (err) { res = null; }
      if (!res || !res.success) {
        showToast(res?.message || 'Não foi possível apagar as contagens. Tente novamente.', 'error');
        return;
      }
      const apagadas = Number(res.data?.apagadas ?? 0);
      if (apagadas < total) {
        const mantidas = total - apagadas;
        const feitas = apagadas > 0 ? `${pluralizar(apagadas, 'contagem apagada', 'contagens apagadas')}. ` : '';
        showToast(`${feitas}${pluralizar(mantidas, 'contagem já tinha', 'contagens já tinham')} sido finalizada${mantidas === 1 ? '' : 's'} ou apagada${mantidas === 1 ? '' : 's'} e ${mantidas === 1 ? 'foi mantida' : 'foram mantidas'}.`, 'info');
      } else {
        showToast(apagadas === 1 ? 'Contagem apagada.' : `${apagadas} contagens apagadas.`, 'success');
      }
      await this.aposApagar();
    } finally {
      this._apagandoLote = false;
      if (botao) { botao.disabled = false; botao.removeAttribute('aria-busy'); }
    }
  },

  /**
   * Carrega histórico de contagens do backend
   */
  async carregar() {
    const listaEl = document.getElementById('lista-historico');
    const counterEl = document.getElementById('historico-counter-total');

    if (listaEl) {
      listaEl.setAttribute('aria-busy', 'true');
      listaEl.innerHTML = '<div role="status" aria-live="polite" style="text-align:center; padding:30px; color:var(--cor-texto-mudo)"><span class="spinner" aria-hidden="true"></span> Carregando histórico...</div>';
    }

    const requisicao = ++this._requisicao;
    let res;
    try {
      res = await API.get(`/contagens?page=${this.pagina}&limit=${this.limite}`);
    } finally {
      listaEl?.removeAttribute?.('aria-busy');
    }
    // Cliques rápidos em Anterior/Próxima: só a última resposta vale.
    if (requisicao !== this._requisicao) return;

    if (!res || !res.success || !res.data) {
      if (listaEl) {
        listaEl.innerHTML = '<div style="text-align:center; padding:30px; color:var(--cor-texto-mudo)">Erro ao carregar histórico de contagens.</div>';
      }
      return;
    }

    this.contagens = res.data.contagens || [];
    // Apagar a última contagem de uma página deixa a página vazia: volta para a anterior.
    if (this.contagens.length === 0 && this.pagina > 1) {
      this.pagina -= 1;
      return this.carregar();
    }
    this.temProxima = this.contagens.length === this.limite;
    this.atualizarPaginacao();

    if (counterEl) {
      counterEl.textContent = this.contagens.length;
    }
    const barra = document.getElementById('historico-filtro-barra');
    if (barra) barra.hidden = this.contagens.length === 0;

    await this.carregarEmAberto();

    if (this.contagens.length === 0) {
      if (listaEl) {
        listaEl.innerHTML = `
          <div style="text-align:center; padding:40px 20px; color:var(--cor-texto-secundario)">
            <i class="ti ti-history-off" style="font-size:2.5rem; margin-bottom:8px; display:block"></i>
            <p style="margin:0 0 6px">Nenhuma contagem registrada ainda. Quando alguém finalizar uma contagem, ela aparece aqui.</p>
            <p style="margin:0; font-size:0.85rem">Conciliação compara o que foi contado com o saldo de referência.</p>
          </div>
        `;
      }
      return;
    }

    this.renderizar();
  },

  mudarPagina(direcao) {
    if (direcao > 0 && !this.temProxima) return;
    if (direcao < 0 && this.pagina <= 1) return;
    this.pagina += direcao > 0 ? 1 : -1;
    return this.carregar();
  },

  atualizarPaginacao() {
    const controles = document.getElementById('historico-paginacao');
    if (!controles) return;
    const anterior = document.getElementById('historico-pagina-anterior');
    const proxima = document.getElementById('historico-pagina-proxima');
    const rotulo = document.getElementById('historico-pagina-atual');
    if (anterior) anterior.disabled = this.pagina <= 1;
    if (proxima) proxima.disabled = !this.temProxima;
    if (rotulo) rotulo.textContent = `Página ${this.pagina}`;
    controles.hidden = this.pagina <= 1 && !this.temProxima;
  },

  /**
   * Renderiza os cards expansíveis do histórico com proteção XSS
   */
  filtro: 'todas',

  /** Filtra a lista já carregada (Todas / Em andamento / Finalizadas), sem nova requisição */
  filtrar(filtro) {
    this.filtro = ['em_andamento', 'finalizada'].includes(filtro) ? filtro : 'todas';
    this.renderizar();
  },

  renderizar() {
    const listaEl = document.getElementById('lista-historico');
    if (!listaEl) return;

    const filtro = this.filtro || 'todas';
    document.querySelectorAll?.('#historico-filtro-barra .historico-chip').forEach(chip => {
      chip.setAttribute('aria-pressed', chip.dataset.histFiltro === filtro ? 'true' : 'false');
    });
    const visiveis = filtro === 'todas' ? this.contagens : this.contagens.filter(c => c.status === filtro);
    const counterEl = document.getElementById('historico-counter-total');
    if (counterEl) counterEl.textContent = visiveis.length;
    if (!visiveis.length) {
      listaEl.innerHTML = `
        <div style="text-align:center; padding:30px 20px; color:var(--cor-texto-secundario)">
          <p style="margin:0 0 12px">Nenhuma contagem com este filtro.</p>
          <button type="button" class="btn btn-outline btn-sm btn-alvo-44" data-hist-filtro="todas">Limpar filtro</button>
        </div>`;
      return;
    }

    const podeApagar = this.podeApagar();
    listaEl.innerHTML = visiveis.map(c => {
      const dataFormatada = formatarData(c.finalizado_em || c.iniciado_em);
      const pecas = c.tipo === 'pecas_queijo';
      const finalizada = c.status === 'finalizada';
      const temDif = !pecas && finalizada && c.tem_diferenca;
      const totalVencidos = !pecas && finalizada ? Number(c.total_vencidos || 0) : 0;
      const statusIcon = !finalizada ? 'ti-clock' : temDif ? 'ti-alert-triangle' : 'ti-circle-check';
      const statusColor = !finalizada ? 'var(--cor-aviso)' : temDif ? 'var(--cor-perigo)' : 'var(--cor-sucesso)';
      const statusTexto = pecas ? `Peças de queijo · ${Rotulos.statusContagem(c.status)}` : !finalizada ? `Geral · ${Rotulos.statusContagem(c.status)}` : Rotulos.statusContagem(c.status, temDif);
      const badgeClass = !finalizada ? 'badge-warning' : temDif ? 'badge-danger' : 'badge-success';

      const fornecedores = Array.isArray(c.fornecedores) ? c.fornecedores : [];

      return `
        <div class="hist-card" id="hist-card-${escapeHtml(c.id)}">
          <div class="hist-card-header">
            <i class="ti ${statusIcon} status-icon" style="color:${statusColor}"></i>
            <button type="button" class="hist-card-toggle" id="hist-toggle-${escapeHtml(c.id)}" data-click="action-76" data-arg-0="${escapeHtml(c.id)}" aria-expanded="false" aria-controls="hist-body-${escapeHtml(c.id)}">
              <span class="hist-card-info">
              <span class="data">${dataFormatada}</span>
              <span class="resumo">
                Iniciado por: <strong>${escapeHtml(c.iniciado_por_nome || 'Usuário')}</strong>
                <span class="hist-resumo-status"><span aria-hidden="true">•</span> <span class="badge ${badgeClass}">${statusTexto}</span></span>
                ${totalVencidos ? `<span class="badge badge-warning">${totalVencidos} unidades vencidas</span>` : ''}
              </span>
              <span class="hist-chips">
                ${fornecedores.map(f => `
                  <span class="hist-chip">
                    ${escapeHtml(f.fornecedor)} ${pecas || c.status !== 'finalizada' ? '' : f.tem_diferenca ? '<i class="ti ti-alert-triangle" aria-hidden="true"></i>' : '✓'}
                  </span>
                `).join('')}
              </span>
              </span>
              <i class="ti ti-chevron-down hist-chevron" aria-hidden="true"></i>
            </button>
            <div class="hist-actions">
              ${temDif || totalVencidos ? `
                <button class="btn btn-outline btn-sm" title="Baixar relatório Excel"
                        aria-label="${escapeHtml(`Baixar relatório Excel da contagem de ${dataFormatada} iniciada por ${c.iniciado_por_nome || 'Usuário'}`)}"
                        data-click="action-77" data-arg-0="${escapeHtml(c.id)}">
                  <i class="ti ti-file-spreadsheet" aria-hidden="true"></i> Excel
                </button>
              ` : ''}
              ${!finalizada && podeApagar ? `
                <button type="button" class="btn btn-ghost btn-sm btn-trash" title="Apagar contagem"
                        aria-label="Apagar contagem iniciada por ${escapeHtml(c.iniciado_por_nome || 'Usuário')} em ${escapeHtml(dataFormatada)}"
                        data-click="historico-apagar" data-id="${escapeHtml(c.id)}">
                  <i class="ti ti-trash" aria-hidden="true"></i> Apagar
                </button>
              ` : ''}
            </div>
          </div>
          <div class="hist-card-body" id="hist-body-${escapeHtml(c.id)}" aria-labelledby="hist-toggle-${escapeHtml(c.id)}" hidden>
            <div style="padding:12px 0; color:var(--cor-texto-mudo); text-align:center">
              <span class="spinner"></span> Carregando detalhes dos itens...
            </div>
          </div>
        </div>
      `;
    }).join('');
  },

  /**
   * Expande/recolhe card e busca detalhes via API
   */
  async toggleDetalhes(id) {
    const card = document.getElementById(`hist-card-${id}`);
    const body = document.getElementById(`hist-body-${id}`);
    if (!card || !body) return;

    const expandido = card.classList.contains('expanded');
    const toggle = card.querySelector?.('.hist-card-toggle');

    if (expandido) {
      card.classList.remove('expanded');
      body.hidden = true;
      toggle?.setAttribute('aria-expanded', 'false');
    } else {
      card.classList.add('expanded');
      body.hidden = false;
      toggle?.setAttribute('aria-expanded', 'true');

      // Buscar detalhes completos no backend
      const res = await API.get(`/contagens/${id}`);
      if (body.hidden) return;
      if (!res || !res.success || !res.data?.contagem) {
        body.innerHTML = '<div style="padding:10px; color:var(--cor-perigo)">Erro ao carregar itens da contagem.</div>';
        return;
      }

      const c = res.data.contagem;
      const pecas = c.tipo === 'pecas_queijo';
      const fornecedores = c.fornecedores || [];

      if (fornecedores.length === 0) {
        body.innerHTML = '<div style="padding:10px; color:var(--cor-texto-mudo)">Nenhum produtor registrado.</div>';
        return;
      }

      body.innerHTML = fornecedores.map(f => `
        <div class="grupo-fornecedor">
          <div class="grupo-header">
            <span><i class="ti ti-truck"></i> ${escapeHtml(f.fornecedor)}</span>
            <span class="badge ${c.status !== 'finalizada' ? 'badge-warning' : !pecas && f.tem_diferenca ? 'badge-danger' : 'badge-success'}">
              ${pecas ? `Peças de queijo · ${Rotulos.statusContagem(c.status)}` : Rotulos.statusContagem(c.status, !!f.tem_diferenca)}
            </span>
          </div>
          <div class="grupo-body">
            ${(f.produtos || []).map(p => `
              <div class="grupo-produto">
                <div>
                  <strong>${escapeHtml(p.nome)}</strong>
                  <span style="color:var(--cor-texto-mudo); font-size:.8rem; margin-left:6px">SKU: ${escapeHtml(p.codigo)}</span>
                </div>
                <div style="display:flex; gap:12px; align-items:center; font-size:.8125rem">
                  ${!pecas && c.status === 'finalizada' ? `<span>Estoque: <strong>${p.estoque_referencia ?? '—'}</strong></span>` : ''}
                  <span>${pecas ? 'Quantidade de peças' : 'Físico'}: <strong>${p.quantidade_contada ?? '—'}</strong></span>
                  ${!pecas && c.status === 'finalizada' && Number(p.quantidade_vencida || 0) > 0 ? `<span>Vencidas: <strong>${Number(p.quantidade_vencida)}</strong></span><span>Baixa efetiva: <strong>${Number(p.quantidade_vencida_baixada || 0)}</strong></span><span>Estoque antes da baixa: <strong>${p.estoque_antes_baixa_vencidos ?? '—'}</strong></span><span>Saldo após a baixa: <strong>${p.estoque_antes_baixa_vencidos == null ? '—' : Number(p.estoque_antes_baixa_vencidos) - Number(p.quantidade_vencida_baixada || 0)}</strong></span>${Number(p.quantidade_vencida) > Number(p.quantidade_vencida_baixada || 0) ? `<span>Não descontadas: <strong>${Number(p.quantidade_vencida) - Number(p.quantidade_vencida_baixada || 0)}</strong></span>` : ''}` : ''}
                  ${!pecas && c.status === 'finalizada' ? `<span class="badge ${p.diferenca === 0 ? 'badge-neutral' : (p.diferenca > 0 ? 'badge-success' : 'badge-danger')}">
                    ${p.diferenca > 0 ? '+' : ''}${p.diferenca}
                  </span>` : ''}
                </div>
              </div>
            `).join('')}
          </div>
        </div>
      `).join('');
    }
  },

  /**
   * Dispara o download da planilha Excel de divergências
   */
  async baixarExcel(id) {
    const res = await API.get(`/contagens/${encodeURIComponent(id)}`);
    if (!res?.success || res.data?.contagem?.tipo === 'pecas_queijo') return;
    const dataAtual = new Date().toLocaleDateString('pt-BR').replace(/\//g, '_');
    API.download(`/relatorios/contagens/${id}/excel`, `relatorio_divergencias_${dataAtual}.xlsx`);
  }
};

// Filtros Todas / Em andamento / Finalizadas do histórico do administrador
if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('click', (e) => {
    const alvo = e.target && e.target.closest ? e.target.closest('[data-hist-filtro]') : null;
    if (!alvo) return;
    const veioDaLista = !!alvo.closest('#lista-historico');
    Historico.filtrar(alvo.dataset.histFiltro);
    const chip = document.querySelector?.('#historico-filtro-barra .historico-chip[aria-pressed="true"]');
    if (chip && veioDaLista) chip.focus();
  });
}

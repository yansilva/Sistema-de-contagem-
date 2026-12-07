const MSG_SEM_CONEXAO = 'Não foi possível conectar ao servidor. Verifique sua conexão e tente novamente.';
const MSG_DEMORA = 'O servidor demorou demais para responder. Verifique sua conexão e tente novamente.';

/** Mensagem do toast para uma falha de rede: separa "estourou o tempo" de "sem conexão". */
function mensagemFalhaRede(err) {
  return err && err.name === 'AbortError' ? MSG_DEMORA : MSG_SEM_CONEXAO;
}

/**
 * Cliente HTTP da API REST com interceptação de tokens e auto-refresh
 */
const API = {
  baseURL: '/api',
  // Conexão que "pendura" (4G fraco) não pode prender a fila de salvamento: passou disso, é falha de rede.
  timeoutMs: 20000,
  isRefreshing: false,
  refreshSubscribers: [],

  /** fetch que aborta depois de timeoutMs sem resposta. O abort cai nos mesmos catch da falha de rede. */
  async fetchComTimeout(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  },

  subscribeTokenRefresh(cb) {
    this.refreshSubscribers.push(cb);
  },

  onRefreshed(token) {
    this.refreshSubscribers.forEach((cb) => cb(token));
    this.refreshSubscribers = [];
  },

  /**
   * Executa requisições HTTP com autenticação JWT e auto-renovação
   */
  async request(path, options = {}) {
    const token = sessionStorage.getItem('accessToken');
    const headers = {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {})
    };

    try {
      const res = await this.fetchComTimeout(this.baseURL + path, {
        ...options,
        headers
      });

      // Se token expirou (401), tenta renovação transparente via refresh token
      if (res.status === 401 && !path.includes('/auth/login') && !path.includes('/auth/refresh')) {
        const renovacao = await this.refreshToken();
        if (renovacao.token) {
          headers['Authorization'] = `Bearer ${renovacao.token}`;
          // await: se a rede cair no reenvio, cai no catch abaixo em vez de escapar para quem chamou
          return await this.fetchComTimeout(this.baseURL + path, { ...options, headers });
        }
        return this.aoFalharRenovacao(renovacao);
      }

      return res;
    } catch (err) {
      console.error('[API ERROR]', path, err);
      showToast(mensagemFalhaRede(err), 'error');
      return null;
    }
  },

  /**
   * Falha ao renovar o token: só sessão inválida (401/403 do servidor) desloga.
   * Sem rede, 5xx ou 429 mantém tokens e tela (e o que foi digitado); a próxima chamada tenta de novo.
   */
  aoFalharRenovacao(renovacao) {
    if (renovacao.invalido) {
      Auth.deslogar();
    } else {
      showToast(mensagemFalhaRede(renovacao.erro), 'error');
    }
    return null;
  },

  /**
   * Renova o access token usando o refresh token com rotação de segurança.
   * Devolve { token } em sucesso, { invalido: true } quando o servidor recusa o refresh token (401/403)
   * ou ele não existe, e { semRede: true } em qualquer outra falha (rede, 5xx, 429, resposta ilegível).
   */
  async refreshToken() {
    // Descarta sessões persistentes legadas; exige novo login nessa aba.
    localStorage.removeItem('refreshToken');
    const refreshToken = sessionStorage.getItem('refreshToken');
    if (!refreshToken) return { invalido: true };

    if (this.isRefreshing) {
      return new Promise((resolve) => {
        this.subscribeTokenRefresh((resultado) => resolve(resultado));
      });
    }

    this.isRefreshing = true;
    let resultado = { semRede: true };

    try {
      const res = await this.fetchComTimeout(this.baseURL + '/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken })
      });

      if (res.status === 401 || res.status === 403) {
        sessionStorage.removeItem('refreshToken');
        localStorage.removeItem('refreshToken');
        sessionStorage.removeItem('accessToken');
        resultado = { invalido: true };
      } else if (res.ok) {
        const json = await res.json();
        const novoAccessToken = json.data?.accessToken || json.accessToken;
        const novoRefreshToken = json.data?.refreshToken || json.refreshToken;

        if (novoAccessToken) {
          sessionStorage.setItem('accessToken', novoAccessToken);
          resultado = { token: novoAccessToken };
        }
        if (novoRefreshToken) {
          sessionStorage.setItem('refreshToken', novoRefreshToken);
          localStorage.removeItem('refreshToken');
        }
      }
    } catch (err) {
      console.error('[API REFRESH ERROR]:', err);
      resultado = { semRede: true, erro: err };
    } finally {
      this.isRefreshing = false;
      // Libera as requisições concorrentes com o mesmo resultado, inclusive quando a renovação falha.
      this.onRefreshed(resultado);
    }
    return resultado;
  },

    /**
   * Processa a resposta do servidor de maneira segura
   */
  async parseResponse(res) {
    if (!res) {
      return {
        success: false,
        message: MSG_SEM_CONEXAO
      };
    }

    try {
      const contentType = res.headers.get('content-type') || '';
      // Repassa o HTTP status e o Retry-After (segundos) nos erros, sem alterar success/message.
      const infoErro = {};
      if (res.ok === false) {
        infoErro.status = res.status;
        const ra = parseInt(res.headers.get('retry-after'), 10);
        if (Number.isFinite(ra) && ra > 0) infoErro.retryAfter = ra;
      }

      if (contentType.includes('application/json')) {
        const corpo = await res.json();
        if (res.ok === false && corpo && typeof corpo === 'object' && !Array.isArray(corpo)) {
          // O rate limit do servidor responde { erro, mensagem } em vez de { success, message }.
          if (corpo.message === undefined && corpo.mensagem) corpo.message = corpo.mensagem;
          if (corpo.success === undefined) corpo.success = false;
          return Object.assign(corpo, infoErro);
        }
        return corpo;
      }

      if (res.status === 404) {
        return {
          ...infoErro,
          success: false,
          message: 'Endpoint de API não encontrado (HTTP 404).'
        };
      }

      if (res.status >= 500) {
        return {
          ...infoErro,
          success: false,
          message: 'Erro interno no servidor (HTTP ' + res.status + '). Verifique se DATABASE_URL e JWT_SECRET estão configurados na Vercel e faça um Redeploy.'
        };
      }

      const text = await res.text();
      return {
        ...infoErro,
        success: false,
        message: text || ('Erro na requisição (HTTP ' + res.status + ').')
      };
    } catch (e) {
      return {
        success: false,
        message: 'Falha ao interpretar resposta do servidor (HTTP ' + res.status + ').'
      };
    }
  },

  // GETs idênticos disparados ao mesmo tempo (ex.: duas telas pedindo /usuarios) compartilham uma única requisição.
  // Não há cache: assim que a resposta chega, o próximo GET vai à rede de novo.
  _getsEmVoo: new Map(),

  get(path) {
    const emVoo = this._getsEmVoo.get(path);
    if (emVoo) return emVoo;
    const requisicao = this.request(path, { method: 'GET' })
      .then((res) => this.parseResponse(res))
      .finally(() => this._getsEmVoo.delete(path));
    this._getsEmVoo.set(path, requisicao);
    return requisicao;
  },

  async post(path, data) {
    const res = await this.request(path, {
      method: 'POST',
      body: JSON.stringify(data)
    });
    return this.parseResponse(res);
  },

  async put(path, data) {
    const res = await this.request(path, {
      method: 'PUT',
      body: JSON.stringify(data)
    });
    return this.parseResponse(res);
  },

  async patch(path, data) {
    const res = await this.request(path, {
      method: 'PATCH',
      body: JSON.stringify(data)
    });
    return this.parseResponse(res);
  },

  async delete(path, data) {
    const res = await this.request(path, {
      method: 'DELETE',
      ...(data === undefined ? {} : { body: JSON.stringify(data) })
    });
    return this.parseResponse(res);
  },

  /**
   * Upload multipart/form-data (ex: relatórios PDF)
   */
  async upload(path, formData) {
    const token = sessionStorage.getItem('accessToken');
    const headers = {
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    };

    try {
      const res = await this.fetchComTimeout(this.baseURL + path, {
        method: 'POST',
        headers,
        body: formData
      });

      if (res.status === 401) {
        const renovacao = await this.refreshToken();
        if (renovacao.token) {
          headers['Authorization'] = `Bearer ${renovacao.token}`;
          const retryRes = await this.fetchComTimeout(this.baseURL + path, {
            method: 'POST',
            headers,
            body: formData
          });
          return retryRes.json();
        }
        return this.aoFalharRenovacao(renovacao);
      }

      return res.json();
    } catch (err) {
      console.error('[API UPLOAD ERROR]', path, err);
      showToast(err && err.name === 'AbortError' ? MSG_DEMORA : 'Erro de conexão ao enviar o arquivo.', 'error');
      return null;
    }
  },

  /**
   * Baixa arquivos binários (ex: relatórios Excel .xlsx)
   */
  async download(path, nomeArquivo) {
    const token = sessionStorage.getItem('accessToken');
    try {
      const res = await fetch(this.baseURL + path, {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });

      if (!res.ok) {
        const erro = await res.json();
        showToast(erro.message || 'Erro ao gerar download do arquivo.', 'error');
        return;
      }

      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = nomeArquivo;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      console.error('[API DOWNLOAD ERROR]:', err);
      showToast('Falha no download do relatório.', 'error');
    }
  }
};

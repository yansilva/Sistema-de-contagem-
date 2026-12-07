const audit = require('./auditService');
function registrar(client, req, empresaId, acao, extra = {}) {
  return audit.registrar(client, req.auditContext, {
    escopo:'plataforma', atorTipo:'usuario_plataforma', atorId:req.usuario.id,
    atorPapel:req.usuario.papel, atorRotulo:req.usuario.email,
    empresaAfetadaId:empresaId, acao, entidade:'empresa', entidadeId:empresaId,
    eventoChave:acao, ...extra
  });
}
module.exports = {registrar};

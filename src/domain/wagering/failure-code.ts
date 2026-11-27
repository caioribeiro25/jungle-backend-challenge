/**
 * Taxonomia estável de falhas, legível por máquina.
 *
 * O provedor decide o que fazer pelo código, nunca pela mensagem:
 * - NÃO reenviar a mesma transação: o resultado é definitivo (replay devolve o mesmo);
 * - CORRIGIR o payload: enviar uma NOVA transação (novo id externo) corrigida;
 * - REENVIAR depois: só falhas transitórias, que não viram FailureCode persistido
 *   (são respostas 503 sem registro).
 */
export enum FailureCode {
  // ---- Saldo ---------------------------------------------------------------
  /** BET maior que o saldo. Definitivo para esta transação. */
  InsufficientFunds = 'INSUFFICIENT_FUNDS',
  /** REFUND/ROLLBACK que deixaria o saldo negativo (ex.: ROLLBACK de WIN já gasto). Requer ação operacional. */
  ReversalWouldOverdraw = 'REVERSAL_WOULD_OVERDRAW',

  // ---- Referência ----------------------------------------------------------
  /** A referência não chegou dentro do prazo de reprocessamento. */
  ReferenceNotFound = 'REFERENCE_NOT_FOUND',
  /** Referência de outro provider, player, wallet, moeda ou rodada. Corrigir payload. */
  ReferenceMismatch = 'REFERENCE_MISMATCH',
  /** Tipo de referência não permitido (ex.: REFUND de um WIN). Corrigir payload. */
  ReferenceKindNotAllowed = 'REFERENCE_KIND_NOT_ALLOWED',
  /** A referência existe, mas foi REJECTED/FAILED — não há o que reverter. */
  ReferenceNotProcessed = 'REFERENCE_NOT_PROCESSED',
  /** A referência já foi revertida antes. Definitivo. */
  ReferenceAlreadyReversed = 'REFERENCE_ALREADY_REVERSED',
  /** Valor da reversão diferente do valor da referência (reversão parcial fora de escopo). Corrigir payload. */
  ReversalAmountMismatch = 'REVERSAL_AMOUNT_MISMATCH',

  // ---- Wallet (validados antes de persistir; não são gravados) --------
  WalletNotFound = 'WALLET_NOT_FOUND',
  /** playerId do payload não é o dono da wallet. */
  WalletPlayerMismatch = 'WALLET_PLAYER_MISMATCH',
  /** Moeda da operação diferente da moeda da wallet. */
  CurrencyMismatch = 'CURRENCY_MISMATCH',

  // ---- Infraestrutura (status FAILED) --------------------------------------
  /** Erro permanente de infraestrutura após esgotar tentativas. Auditável. */
  PermanentInfrastructureFailure = 'PERMANENT_INFRASTRUCTURE_FAILURE',
}

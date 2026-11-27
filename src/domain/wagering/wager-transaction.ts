import type { ExponentialBackoff } from '../shared/exponential-backoff';
import type { Money } from '../shared/money';
import { LedgerDirection } from '../wallet/ledger-direction';
import type { Wallet } from '../wallet/wallet';
import { FailureCode } from './failure-code';
import { SUBMITTABLE_KINDS, WagerTransactionKind } from './wager-transaction-kind';
import { TERMINAL_STATUSES, WagerTransactionStatus } from './wager-transaction-status';
import { InvalidTransactionStateError, InvalidWagerTransactionError } from './wagering-errors';

/** Provider reservado para transações internas (OPENING). */
export const INTERNAL_PROVIDER_ID = 'internal';

/** Que tipo de transação cada kind pode referenciar. Vazio = não aceita referência. */
const ALLOWED_REFERENCE_KINDS: Readonly<Record<WagerTransactionKind, readonly WagerTransactionKind[]>> = {
  [WagerTransactionKind.Opening]: [],
  [WagerTransactionKind.Bet]: [],
  [WagerTransactionKind.Win]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Loss]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Refund]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Rollback]: [
    WagerTransactionKind.Bet,
    WagerTransactionKind.Win,
    WagerTransactionKind.Refund,
  ],
};

/** Limites iguais aos do schema (ck_wager_text_lengths). */
const MAX_LENGTH = {
  providerId: 64,
  externalTransactionId: 128,
  idempotencyKey: 255,
  roundId: 128,
  gameId: 128,
} as const;

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Resultado da análise de uma referência:
 * - VALID: pode aplicar;
 * - NOT_READY: ainda não dá para decidir (não chegou, ou chegou mas ainda está pendente) → esperar;
 * - INVALID: regra de negócio violada → rejeitar com o código.
 */
export type ReferenceAssessment =
  | { readonly kind: 'VALID' }
  | { readonly kind: 'NOT_READY' }
  | { readonly kind: 'INVALID'; readonly failureCode: FailureCode };

export interface CreateWagerTransactionProps {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string;
  createdAt: Date;
}

export interface OpeningTransactionProps {
  id: string;
  walletId: string;
  playerId: string;
  money: Money;
  payloadHash: string;
  at: Date;
}

export interface WagerTransactionState {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  /** Ausente apenas em OPENING. */
  roundId: string | undefined;
  /** Ausente apenas em OPENING. */
  gameId: string | undefined;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId: string | undefined;
  createdAt: Date;
  status: WagerTransactionStatus;
  referenceTransactionId: string | undefined;
  failureCode: FailureCode | undefined;
  processedAt: Date | undefined;
  /** Saldo observado ao finalizar: o replay idempotente devolve exatamente este valor. */
  balanceAfter: Money | undefined;
  /** Tentativas de reprocessamento feitas enquanto PENDING_REFERENCE. */
  attempts: number;
  nextAttemptAt: Date | undefined;
}

export interface MarkProcessedProps {
  referenceTransactionId: string | undefined;
  balanceAfter: Money;
  at: Date;
}

const copyDate = (date: Date | undefined): Date | undefined =>
  date === undefined ? undefined : new Date(date.getTime());

/**
 * Uma operação de um provedor sobre uma wallet.
 *
 * Campos de negócio são imutáveis (`readonly`). Só o ciclo de vida muda —
 * status, referência resolvida, código de falha — e apenas pelos métodos de
 * transição, que recusam mexer em transação terminal.
 */
export class WagerTransaction {
  public readonly id: string;
  public readonly providerId: string;
  public readonly externalTransactionId: string;
  public readonly idempotencyKey: string;
  public readonly payloadHash: string;
  public readonly walletId: string;
  public readonly playerId: string;
  public readonly roundId: string | undefined;
  public readonly gameId: string | undefined;
  public readonly kind: WagerTransactionKind;
  public readonly money: Money;
  /** Id da referência NO PROVEDOR — não o id interno. */
  public readonly referenceExternalTransactionId: string | undefined;
  private readonly _createdAt: Date;

  private _status: WagerTransactionStatus;
  private _referenceTransactionId: string | undefined;
  private _failureCode: FailureCode | undefined;
  private _processedAt: Date | undefined;
  private _balanceAfter: Money | undefined;
  private _attempts: number;
  private _nextAttemptAt: Date | undefined;

  /**
   * Recebe um objeto nomeado em vez de ~20 parâmetros posicionais:
   * impossível trocar a ordem de dois campos do mesmo tipo sem perceber.
   */
  private constructor(state: WagerTransactionState) {
    this.id = state.id;
    this.providerId = state.providerId;
    this.externalTransactionId = state.externalTransactionId;
    this.idempotencyKey = state.idempotencyKey;
    this.payloadHash = state.payloadHash;
    this.walletId = state.walletId;
    this.playerId = state.playerId;
    this.roundId = state.roundId;
    this.gameId = state.gameId;
    this.kind = state.kind;
    this.money = state.money;
    this.referenceExternalTransactionId = state.referenceExternalTransactionId;
    this._createdAt = new Date(state.createdAt.getTime());
    this._status = state.status;
    this._referenceTransactionId = state.referenceTransactionId;
    this._failureCode = state.failureCode;
    this._processedAt = copyDate(state.processedAt);
    this._balanceAfter = state.balanceAfter;
    this._attempts = state.attempts;
    this._nextAttemptAt = copyDate(state.nextAttemptAt);
  }

  // ---- Factories -----------------------------------------------------------

  /** Transação vinda de um provedor. Nasce PENDING. */
  static create(props: CreateWagerTransactionProps): WagerTransaction {
    WagerTransaction.assertSubmittable(props);

    return new WagerTransaction({
      ...props,
      referenceExternalTransactionId: props.referenceExternalTransactionId,
      status: WagerTransactionStatus.Pending,
      referenceTransactionId: undefined,
      failureCode: undefined,
      processedAt: undefined,
      balanceAfter: undefined,
      attempts: 0,
      nextAttemptAt: undefined,
    });
  }

  /** Crédito interno de abertura da wallet. Já nasce PROCESSED. */
  static opening(props: OpeningTransactionProps): WagerTransaction {
    if (!props.money.isPositive()) {
      throw new InvalidWagerTransactionError('OPENING amount must be positive');
    }
    WagerTransaction.assertHash(props.payloadHash);

    return new WagerTransaction({
      id: props.id,
      providerId: INTERNAL_PROVIDER_ID,
      externalTransactionId: `opening-${props.walletId}`,
      idempotencyKey: `opening:${props.walletId}`,
      payloadHash: props.payloadHash,
      walletId: props.walletId,
      playerId: props.playerId,
      roundId: undefined,
      gameId: undefined,
      kind: WagerTransactionKind.Opening,
      money: props.money,
      referenceExternalTransactionId: undefined,
      createdAt: props.at,
      status: WagerTransactionStatus.Processed,
      referenceTransactionId: undefined,
      failureCode: undefined,
      processedAt: props.at,
      balanceAfter: props.money,
      attempts: 0,
      nextAttemptAt: undefined,
    });
  }

  /** Reconstrução a partir da persistência — não revalida transições. */
  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(state);
  }

  // ---- Getters -------------------------------------------------------------

  get status(): WagerTransactionStatus {
    return this._status;
  }

  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }

  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }

  get processedAt(): Date | undefined {
    return copyDate(this._processedAt);
  }

  get balanceAfter(): Money | undefined {
    return this._balanceAfter;
  }

  get attempts(): number {
    return this._attempts;
  }

  get nextAttemptAt(): Date | undefined {
    return copyDate(this._nextAttemptAt);
  }

  get createdAt(): Date {
    return new Date(this._createdAt.getTime());
  }

  // ---- Transições ----------------------------------------------------------

  markProcessed(props: MarkProcessedProps): void {
    this.assertNotTerminal('be marked as processed');
    if (this.requiresReference() && props.referenceTransactionId === undefined) {
      throw new InvalidTransactionStateError(this.id, this._status, 'be processed without its reference');
    }
    if (props.referenceTransactionId !== undefined && this.referenceExternalTransactionId === undefined) {
      throw new InvalidTransactionStateError(this.id, this._status, 'resolve a reference it does not have');
    }

    this._status = WagerTransactionStatus.Processed;
    this._referenceTransactionId = props.referenceTransactionId;
    this._balanceAfter = props.balanceAfter;
    this._processedAt = new Date(props.at.getTime());
    this._nextAttemptAt = undefined;
  }

  /** A referência ainda não está disponível: agenda o primeiro reprocessamento. */
  markPendingReference(at: Date, backoff: ExponentialBackoff): void {
    if (this._status !== WagerTransactionStatus.Pending) {
      throw new InvalidTransactionStateError(this.id, this._status, 'become PENDING_REFERENCE');
    }
    if (this.referenceExternalTransactionId === undefined) {
      throw new InvalidTransactionStateError(this.id, this._status, 'wait for a reference it does not have');
    }

    this._status = WagerTransactionStatus.PendingReference;
    this._attempts = 0;
    this._nextAttemptAt = backoff.nextAttemptAt(at, 1);
  }

  /** Mais uma tentativa sem a referência: conta e agenda a próxima. */
  recordReferenceAttempt(at: Date, backoff: ExponentialBackoff): void {
    if (this._status !== WagerTransactionStatus.PendingReference) {
      throw new InvalidTransactionStateError(this.id, this._status, 'record a reference attempt');
    }
    this._attempts += 1;
    this._nextAttemptAt = backoff.nextAttemptAt(at, this._attempts + 1);
  }

  /**
   * Rejeição por regra de negócio.
   * `observedBalance` é o saldo no momento da decisão, devolvido no replay.
   */
  reject(code: FailureCode, observedBalance?: Money): void {
    this.assertNotTerminal('be rejected');
    this._status = WagerTransactionStatus.Rejected;
    this._failureCode = code;
    this._balanceAfter = observedBalance;
    this._nextAttemptAt = undefined;
  }

  /**
   * Erro permanente de infraestrutura. Fica registrado para auditoria.
   * `observedBalance` (como no `reject`) faz o replay devolver sempre a mesma resposta.
   */
  fail(code: FailureCode, observedBalance?: Money): void {
    this.assertNotTerminal('fail');
    this._status = WagerTransactionStatus.Failed;
    this._failureCode = code;
    this._balanceAfter = observedBalance;
    this._nextAttemptAt = undefined;
  }

  // ---- Consultas de domínio ------------------------------------------------

  isTerminal(): boolean {
    return TERMINAL_STATUSES.has(this._status);
  }

  /** LOSS registra o resultado, mas não move saldo. */
  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  /** REFUND e ROLLBACK só existem em relação a outra transação. */
  requiresReference(): boolean {
    return this.isReversal();
  }

  isReversal(): boolean {
    return this.kind === WagerTransactionKind.Refund || this.kind === WagerTransactionKind.Rollback;
  }

  hasReference(): boolean {
    return this.referenceExternalTransactionId !== undefined;
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  hasExhaustedReferenceRetries(backoff: ExponentialBackoff): boolean {
    return backoff.isExhausted(this._attempts);
  }

  /** Direção do lançamento que esta transação produz. ROLLBACK é o inverso da referência. */
  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection {
    switch (this.kind) {
      case WagerTransactionKind.Bet:
        return LedgerDirection.Debit;
      case WagerTransactionKind.Opening:
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Refund:
        return LedgerDirection.Credit;
      case WagerTransactionKind.Rollback: {
        if (reference === undefined) {
          throw new InvalidTransactionStateError(this.id, this._status, 'resolve a ROLLBACK direction without reference');
        }
        return reference.ledgerDirectionFor() === LedgerDirection.Debit
          ? LedgerDirection.Credit
          : LedgerDirection.Debit;
      }
      case WagerTransactionKind.Loss:
        throw new InvalidTransactionStateError(this.id, this._status, 'produce a ledger entry (LOSS)');
      default:
        return assertNever(this.kind);
    }
  }

  /**
   * A transação referenciada pode ser usada? Regras da seção 7:
   * mesmo provider, player, wallet, moeda e rodada; tipo permitido;
   * referência aplicada; reversão com valor igual.
   */
  assessReference(reference: WagerTransaction): ReferenceAssessment {
    const sameContext =
      reference.providerId === this.providerId &&
      reference.externalTransactionId === this.referenceExternalTransactionId &&
      reference.walletId === this.walletId &&
      reference.playerId === this.playerId &&
      reference.money.currency === this.money.currency &&
      reference.roundId === this.roundId;
    if (!sameContext) return invalid(FailureCode.ReferenceMismatch);

    if (!ALLOWED_REFERENCE_KINDS[this.kind].includes(reference.kind)) {
      return invalid(FailureCode.ReferenceKindNotAllowed);
    }

    // A referência existe mas ainda não terminou (ex.: um WIN que espera a
    // própria BET). Não dá para decidir agora: esperar, não rejeitar.
    if (!reference.isTerminal()) return { kind: 'NOT_READY' };

    if (reference.status !== WagerTransactionStatus.Processed) {
      return invalid(FailureCode.ReferenceNotProcessed);
    }

    if (this.isReversal() && !this.money.equals(reference.money)) {
      return invalid(FailureCode.ReversalAmountMismatch);
    }

    return { kind: 'VALID' };
  }

  /** A transação é compatível com a wallet carregada? (player dono e mesma moeda) */
  assessWallet(wallet: Wallet): FailureCode | undefined {
    if (wallet.id !== this.walletId) return FailureCode.WalletNotFound;
    if (wallet.playerId !== this.playerId) return FailureCode.WalletPlayerMismatch;
    if (wallet.currency !== this.money.currency) return FailureCode.CurrencyMismatch;
    return undefined;
  }

  // ---- Validações internas -------------------------------------------------

  private assertNotTerminal(action: string): void {
    if (this.isTerminal()) {
      throw new InvalidTransactionStateError(this.id, this._status, action);
    }
  }

  private static assertSubmittable(props: CreateWagerTransactionProps): void {
    if (props.kind === WagerTransactionKind.Opening) {
      throw new InvalidWagerTransactionError('OPENING is internal and cannot be submitted');
    }
    if (!SUBMITTABLE_KINDS.includes(props.kind)) {
      throw new InvalidWagerTransactionError('unknown kind');
    }

    assertText(props.providerId, 'providerId', MAX_LENGTH.providerId);
    if (props.providerId === INTERNAL_PROVIDER_ID) {
      throw new InvalidWagerTransactionError(`providerId "${INTERNAL_PROVIDER_ID}" is reserved`);
    }
    assertText(props.externalTransactionId, 'externalTransactionId', MAX_LENGTH.externalTransactionId);
    assertText(props.idempotencyKey, 'idempotencyKey', MAX_LENGTH.idempotencyKey);
    assertText(props.roundId, 'roundId', MAX_LENGTH.roundId);
    assertText(props.gameId, 'gameId', MAX_LENGTH.gameId);
    WagerTransaction.assertHash(props.payloadHash);

    const isLoss = props.kind === WagerTransactionKind.Loss;
    if (isLoss ? props.money.isNegative() : !props.money.isPositive()) {
      throw new InvalidWagerTransactionError(
        isLoss ? 'LOSS amount cannot be negative' : `${props.kind} amount must be positive`,
      );
    }

    const hasReference = props.referenceExternalTransactionId !== undefined;
    const acceptsReference = ALLOWED_REFERENCE_KINDS[props.kind].length > 0;
    const requiresReference =
      props.kind === WagerTransactionKind.Refund || props.kind === WagerTransactionKind.Rollback;

    if (requiresReference && !hasReference) {
      throw new InvalidWagerTransactionError(`${props.kind} requires referenceExternalTransactionId`);
    }
    if (!acceptsReference && hasReference) {
      throw new InvalidWagerTransactionError(`${props.kind} does not accept a reference`);
    }
    if (hasReference) {
      assertText(props.referenceExternalTransactionId, 'referenceExternalTransactionId', MAX_LENGTH.externalTransactionId);
      if (props.referenceExternalTransactionId === props.externalTransactionId) {
        throw new InvalidWagerTransactionError('a transaction cannot reference itself');
      }
    }
  }

  private static assertHash(payloadHash: string): void {
    if (!SHA256_HEX.test(payloadHash)) {
      throw new InvalidWagerTransactionError('payloadHash must be a lowercase SHA-256 hex digest');
    }
  }
}

function invalid(failureCode: FailureCode): ReferenceAssessment {
  return { kind: 'INVALID', failureCode };
}

function assertText(value: unknown, field: string, maxLength: number): void {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLength) {
    throw new InvalidWagerTransactionError(`${field} must be a non-empty string up to ${maxLength} chars`);
  }
}

function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`);
}

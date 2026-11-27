import type { MoneyProps } from '../../domain/shared/money';
import type { WalletView } from '../wallets/wallet-view';

/**
 * Lado de LEITURA (consultas). Separado dos repositórios de escrita:
 * consultas não travam linhas, não passam pelo domínio e devolvem
 * diretamente o formato da resposta.
 */

export interface LedgerEntryView {
  id: string;
  transactionId: string;
  walletVersion: number;
  direction: string;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  createdAt: string;
}

export interface TransactionView {
  id: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string | null;
  gameId: string | null;
  kind: string;
  money: MoneyProps;
  status: string;
  failureCode: string | null;
  referenceExternalTransactionId: string | null;
  referenceTransactionId: string | null;
  balanceAfter: MoneyProps | null;
  attempts: number;
  nextAttemptAt: string | null;
  createdAt: string;
  processedAt: string | null;
}

export interface LedgerTotals {
  storedBalance: MoneyProps;
  calculatedBalance: MoneyProps;
  checkedEntries: number;
}

export interface WageringReadModel {
  findWallet(walletId: string): Promise<WalletView | undefined>;
  /** Lançamentos com walletVersion > afterVersion, em ordem crescente. */
  listLedger(walletId: string, afterVersion: number, limit: number): Promise<LedgerEntryView[]>;
  findTransaction(transactionId: string): Promise<TransactionView | undefined>;
  findTransactionByExternalId(providerId: string, externalTransactionId: string): Promise<TransactionView | undefined>;
  /** Saldo guardado e saldo somado do ledger, lidos num MESMO snapshot. */
  ledgerTotals(walletId: string): Promise<LedgerTotals | undefined>;
}

export const READ_MODEL = Symbol('WageringReadModel');

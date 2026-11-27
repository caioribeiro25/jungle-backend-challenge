import type { MoneyProps } from '../../domain/shared/money';
import type { Wallet } from '../../domain/wallet/wallet';

/** Representação da wallet na resposta (contrato da API). */
export interface WalletView {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}

export function toWalletView(wallet: Wallet): WalletView {
  return {
    id: wallet.id,
    playerId: wallet.playerId,
    balance: wallet.balance.toJSON(),
    version: wallet.version,
  };
}

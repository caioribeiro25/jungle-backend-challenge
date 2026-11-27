import { Money, type MoneyProps } from '../../domain/shared/money';
import { WagerTransaction } from '../../domain/wagering/wager-transaction';
import { Wallet } from '../../domain/wallet/wallet';
import { WalletAlreadyExistsError } from '../errors';
import type { RequestContext, WageringEventRecorder } from '../events/wagering-event-recorder';
import { canonicalHash } from '../idempotency/canonical-hash';
import { noopMetrics, type WageringMetrics } from '../ports/observability';
import type { Clock, IdGenerator } from '../ports/system';
import type { TransactionManager } from '../ports/unit-of-work';
import { assertUuid } from '../shared/input-guards';
import { retryOnConcurrencyConflict } from '../shared/retry-on-conflict';
import { toWalletView, type WalletView } from './wallet-view';

export interface CreateWalletCommand {
  playerId: string;
  initialBalance: MoneyProps;
}

/**
 * Abre a wallet. Com saldo inicial > 0, grava NA MESMA transação SQL:
 * wallet + transação interna OPENING + lançamento CREDIT.
 */
export class CreateWalletUseCase {
  constructor(
    private readonly transactions: TransactionManager,
    private readonly events: WageringEventRecorder,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    private readonly metrics: WageringMetrics = noopMetrics,
  ) {}

  async execute(
    command: CreateWalletCommand,
    request: RequestContext = { correlationId: this.ids.next() },
  ): Promise<WalletView> {
    assertUuid(command.playerId, 'playerId');
    const initialBalance = Money.from(command.initialBalance);

    // Duas criações simultâneas para o mesmo player: a segunda esbarra no
    // UNIQUE (player_id, currency), é repetida e então responde "já existe".
    return retryOnConcurrencyConflict(
      () => this.transactions.run(async (uow) => {
        const existing = await uow.wallets.findByPlayerAndCurrency(command.playerId, initialBalance.currency);
        if (existing) throw new WalletAlreadyExistsError();

        const at = this.clock.now();
        const walletId = this.ids.next();
        const openingTransactionId = this.ids.next();
        const { wallet, openingEntry } = Wallet.open({
          id: walletId,
          playerId: command.playerId,
          initialBalance,
          openingTransactionId,
          openingEntryId: this.ids.next(),
          at,
        });

        uow.wallets.add(wallet);
        if (openingEntry) {
          const opening = WagerTransaction.opening({
            id: openingTransactionId,
            walletId,
            playerId: command.playerId,
            money: initialBalance,
            payloadHash: canonicalHash({ playerId: command.playerId, initialBalance: initialBalance.toJSON() }),
            at,
          });
          uow.transactions.add(opening);
          uow.ledger.add(openingEntry);
          this.events.recordProcessed(uow.outbox, opening, wallet, openingEntry, request);
        }

        return toWalletView(wallet);
      }),
      { onRetry: () => this.metrics.recordRetry('create_wallet', 'concurrency_conflict') },
    );
  }
}
